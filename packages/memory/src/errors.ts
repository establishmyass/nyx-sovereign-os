/**
 * What memory refuses, in words for the owner.
 * @module @nyx-os/memory/errors
 */

import { NyxError } from '@nyx-os/kernel'

/** Raised when a memory, rule or promise can't be kept as it is. */
export class MemoryValidationError extends NyxError {
  constructor(message: string) {
    super(message, 'MEMORY_VALIDATION_ERROR')
  }
}

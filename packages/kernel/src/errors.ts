/**
 * Core branded identifier helper and typed error base class for Nyx OS.
 * @module @nyx-os/kernel/errors
 */

/** Nominally branded string type ensuring domain IDs are never mixed up. */
export type Branded<TBrand extends string, TBase = string> = TBase & { readonly __brand: TBrand }

/** Cast a validated primitive string into a nominally branded domain ID. */
export function brandString<T extends Branded<string>>(value: string): T {
  return value as T
}

/** Structured error carrying a message, machine-readable code, and optional metadata. */
export class NyxError extends Error {
  readonly code: string
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(message: string, code: string = 'NYX_ERROR', details?: Readonly<Record<string, unknown>>) {
    super(message)
    this.name = 'NyxError'
    this.code = code
    this.details = details
  }
}

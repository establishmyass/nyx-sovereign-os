/**
 * What is wrong with something that came in, and which keys something uses.
 * @module @nyx-os/forge/checks
 */

import { lookup } from 'node:dns/promises'
import { NyxError, isBlockedPrivateIp, isLocalHost, lookUpThrough, readWayOut } from '@nyx-os/kernel'

/** A key stands in the settings of a plugin only by its name. */
const SECRET_REF_TOKEN = /\{\{secret:([A-Za-z_][A-Za-z0-9_]*)\}\}/g

export class ForgeValidationError extends NyxError {
  constructor(message: string) {
    super(message, 'FORGE_VALIDATION_ERROR')
  }
}

/** An address in the owner's own network, also under a name of its own. There, many services have no https. */
export async function isAtHome(host: string): Promise<boolean> {
  if (isLocalHost(host)) return true
  const wayOut = readWayOut()
  const found = await (wayOut === undefined ? lookup(host, { all: true }).then(all => all.map(item => item.address)) : lookUpThrough(wayOut, host)).catch(() => [])
  return found.length > 0 && found.every(isBlockedPrivateIp)
}

/** The names of the keys that a plugin uses. */
export function secretsOf(spec: unknown): string[] {
  return [...new Set([...JSON.stringify(spec ?? null).matchAll(SECRET_REF_TOKEN)].map(match => match[1] ?? ''))]
}

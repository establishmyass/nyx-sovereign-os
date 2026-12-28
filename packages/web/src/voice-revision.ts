import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { CredentialsVault, NyxKernel } from '@nyx-os/kernel'

/** A settings change ends pending offers and wakes the authenticated clients watching this revision. */
export interface Revision {
  readonly id: string
  readonly tag: string
  readonly revoke: AbortController
}
const localKey = randomBytes(32)

/** Independent sets of grants for direct calls and voice tasks. */
export function voiceRevisions(names: readonly string[]) {
  const revisions = new WeakMap<NyxKernel, Revision>()
  function revoke(kernel: NyxKernel): void {
    const previous = revisions.get(kernel)
    revisions.delete(kernel)
    previous?.revoke.abort()
  }

  function revision(kernel: NyxKernel): Revision {
    // Vault changes can happen outside the voice screen, including a key rotation at the same URL.
    // Keep no plaintext copy. Only the independent random ID is sent to a device.
    const vault = kernel.require<CredentialsVault>('vault')
    const tag = createHmac('sha256', localKey).update(JSON.stringify(vault.listSecretStatus(names)
      .map(({ key, source }) => [source, vault.resolve(key)]))).digest('hex')
    const old = revisions.get(kernel)
    if (old?.tag === tag) return old
    revoke(kernel)
    const next = { id: randomUUID(), tag, revoke: new AbortController() }
    revisions.set(kernel, next)
    return next
  }

  return { revoke, revision }
}

/** Briefly hold a check so a saved change reaches open calls without waiting for a polling interval. */
export function waitForChange(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, 3000)
    if (signal.aborted) finish()
    else signal.addEventListener('abort', finish, { once: true })
  })
}

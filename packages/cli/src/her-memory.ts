/**
 * Where her memory is, and the service that she may search it with.
 * @module @nyx-os/cli/her-memory
 */

import { join } from 'node:path'
import type { CredentialsVault, SettingsStore } from '@nyx-os/kernel'
import type { MeaningService, NyxMemoryOptions } from '@nyx-os/memory'
import { MEANING_SETTING } from '@nyx-os/web'
import { privateGit } from '@nyx-os/workspace'

/** The files that count, the index that is made from them, and Git for their history. */
export const memoryPlaces = (homeDir: string): Required<Pick<NyxMemoryOptions, 'path' | 'folder' | 'git'>> => ({ path: join(homeDir, 'state', 'memory.sqlite'), folder: join(homeDir, 'memory'), git: privateGit })

/**
 * The service that the owner chose for searching by meaning. It reads every memory and every search, so without that
 * choice there is none, whatever keys are saved.
 */
export function chosenMeaning(settings: SettingsStore, vault: CredentialsVault): MeaningService | undefined {
  const { service, url = '', model = '' } = (settings.get(MEANING_SETTING) ?? {}) as { readonly service?: string, readonly url?: string, readonly model?: string }
  // The key is looked up each time, so that one that the owner deleted isn't used any more.
  const key = (): string => {
    const saved = vault.resolve('OPENAI_API_KEY')
    if (saved === undefined) throw new Error('There is no key for OpenAI.')
    return saved
  }
  if (service === 'openai') return embeddings('OpenAI', vault.resolve('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1', 'text-embedding-3-small', key)
  // The owner's own server never gets the key for OpenAI.
  if (service === 'own' && url !== '') return embeddings('Your own server', url, model, () => '')
  return undefined
}

function embeddings(name: string, address: string, model: string, keyNow: () => string): MeaningService {
  const base = address.replace(/\/+$/, '')
  return {
    name: `${base} ${model}`,
    embed: async (text) => {
      const key = keyNow()
      const response = await fetch(`${base}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key === '' ? {} : { authorization: `Bearer ${key}` }) },
        body: JSON.stringify({ model, input: text.slice(0, 8000) }),
        // The owner named this one server, so her memory goes nowhere else, also when the server says so.
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      }).catch((error: unknown) => { throw new Error(`Nothing answers at ${base}.`, { cause: error }) })
      if (!response.ok) throw new Error(`${name} answered with ${response.status}. ${(await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200)}`.trim())
      const { data } = await response.json() as { readonly data?: readonly { readonly embedding?: readonly number[] }[] }
      return Float32Array.from(data?.[0]?.embedding ?? [])
    },
  }
}

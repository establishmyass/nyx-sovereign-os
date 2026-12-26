/** The service with everything around it that a test of a chat app needs. */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CredentialsVault, NyxHttpServer, NyxKernel, SettingsStore, ToolRegistry } from '@nyx-os/kernel'
import { NyxChannelsService, type HeardMessage } from '../../src/index.ts'

export const HER_ADDRESS = 'https://luna.example'

export async function bootChannels({ env = {}, fetchFn, isPublic = true, answer = async msg => `I heard: ${msg.text}` }: {
  readonly env?: Record<string, string>, readonly fetchFn?: typeof fetch, readonly isPublic?: boolean, readonly answer?: (msg: HeardMessage) => Promise<string>
} = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-channels-'))
  const kernel = new NyxKernel()
  const http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'tok' })
  const vault = new CredentialsVault({ homeDir: folder, env: { ...(isPublic ? { NYX_PUBLIC_URL: HER_ADDRESS } : {}), ...env } })
  const settings = new SettingsStore(join(folder, 'settings.json'))
  const tools = new ToolRegistry(kernel)
  for (const [name, part] of Object.entries({ vault, settings, http, tools })) kernel.provide(name, part)
  const channels = await kernel.mount(new NyxChannelsService({ dbPath: join(folder, 'channels.sqlite'), enableTelegramPolling: false, ...(fetchFn === undefined ? {} : { fetchFn }) }))
  const heard: HeardMessage[] = []
  channels.setChatHook(async (msg) => { heard.push(msg); return answer(msg) })
  await http.listen()
  return {
    channels, http, vault, settings, tools, heard,
    stateOf: (channel: string) => channels.listAccess().find(item => item.channel === channel),
    async close(): Promise<void> { await kernel.shutdown(); await http.close(); rmSync(folder, { recursive: true, force: true }) },
  }
}
export type Booted = Awaited<ReturnType<typeof bootChannels>>

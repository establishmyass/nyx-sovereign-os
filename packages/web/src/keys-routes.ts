/**
 * The keys that are saved on the server: their names, never their values. Also the two that her smart home needs.
 * @module @nyx-os/web/keys-routes
 */

import { KNOWN_VAULT_SECRET_KEYS } from '@nyx-os/agent'
import type { NyxForgeService } from '@nyx-os/forge'
import type { CredentialsVault, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { PROVIDER_PRESETS } from '@nyx-os/llm'
import type { NyxMeshService } from '@nyx-os/mesh'
import type { NyxRouterService } from '@nyx-os/router'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

const NAMES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(PROVIDER_PRESETS.flatMap(preset => [
    ...preset.apiKeyEnvs.map(name => [name, preset.name]),
    ...(preset.baseUrlEnv === undefined ? [] : [[preset.baseUrlEnv, `${preset.name}: address`]]),
  ])),
  // From when she could use a personal plan. Nothing reads these any more, and the owner can remove them.
  ...Object.fromEntries(['ANTHROPIC_OAUTH_TOKEN', 'OPENAI_OAUTH_TOKEN', 'XAI_OAUTH_TOKEN', 'COPILOT_GITHUB_TOKEN', 'GITHUB_COPILOT_TOKEN', 'GITHUB_COPILOT_OAUTH_TOKEN', 'NYX_OAUTH_META_GITHUB_COPILOT'].map(name => [name, 'An old plan sign-in, not used any more'])),
  GOOGLE_OAUTH_ACCESS_TOKEN: 'Google: access token',
  SEARXNG_URL: 'Your own SearXNG server',
  BRAVE_API_KEY: 'Brave Search',
  TAVILY_API_KEY: 'Tavily',
  TELEGRAM_BOT_TOKEN: 'Telegram: token of her bot',
  TELEGRAM_ALLOWED_USER_IDS: 'Telegram: accounts that she answers',
  DISCORD_BOT_TOKEN: 'Discord: token of her bot',
  DISCORD_ALLOWED_USER_IDS: 'Discord: accounts that she answers',
  SLACK_BOT_TOKEN: 'Slack: token of her bot',
  SLACK_SIGNING_SECRET: 'Slack: signing secret',
  WHATSAPP_ACCESS_TOKEN: 'WhatsApp: access token',
  WHATSAPP_VERIFY_TOKEN: 'WhatsApp: verify token',
  GITHUB_TOKEN: 'GitHub',
  NOTION_API_KEY: 'Notion',
  LINEAR_API_KEY: 'Linear',
  X_BEARER_TOKEN: 'X',
  HOME_ASSISTANT_URL: 'Home Assistant: address',
  HOME_ASSISTANT_TOKEN: 'Home Assistant: token',
  SOVEREIGN_PC_STT_URL: 'Your own speech server: listens',
  SOVEREIGN_TTS_URL: 'Your own speech server: speaks',
}
/** What she made herself. Each of these belongs to something else, and goes when that is removed. */
const HERS: readonly (readonly [RegExp, string])[] = [
  [/^ACCOUNT_/, 'A mail or calendar account'],
  [/^PLUGIN_/, 'A plugin'],
  [/^NYX_PC_KEY_/, 'A computer that you connected'],
  [/^(?:VAPID_|WEB_PUSH_)/, 'Alerts on your devices'],
  [/^NYX_SHARE_SECRET$/, 'Links to things that you shared'],
  [/^(?:NYX_AUTH_TOKEN|SOVEREIGN_AUTH_TOKEN|SOVEREIGN_MESH_SECRET|NYX_MASTER_KEY)$/, 'How your devices reach her'],
]
const ON_SERVER = 'This key stands in the settings file on your server, so it can only be removed there.'
const herOwn = (name: string): string | undefined => HERS.find(([pattern]) => pattern.test(name))?.[1]

export function registerKeyRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const vault = (): CredentialsVault => kernel.require<CredentialsVault>('vault')

  const labelOf = (name: string): string => {
    if (!name.startsWith('ACCOUNT_')) return herOwn(name) ?? NAMES[name] ?? kernel.get<NyxRouterService>('router')?.listCustomProviders().find(item => item.apiKeyEnv === name)?.name ?? name
    const account = kernel.get<NyxForgeService>('forge')?.accounts.list().find(item => `ACCOUNT_${item.id.toUpperCase()}` === name)
    return account === undefined ? 'A mail or calendar account' : account.address || account.label
  }
  const read = (): object => {
    const saved = vault().listVaultKeys()
    const onServer = vault().listSecretStatus([...new Set([...KNOWN_VAULT_SECRET_KEYS, ...Object.keys(NAMES)])])
      .filter(item => item.configured && item.source !== 'vault' && herOwn(item.key) === undefined).map(item => item.key)
    const show = (name: string): object => ({ name, label: labelOf(name) })
    return {
      keys: saved.filter(name => herOwn(name) === undefined).map(show),
      onServer: onServer.map(show),
      hers: [...new Set(saved.filter(name => herOwn(name) !== undefined).map(labelOf))],
      home: { address: vault().resolve('HOME_ASSISTANT_URL') ?? '', isSet: vault().has('HOME_ASSISTANT_URL') && vault().has('HOME_ASSISTANT_TOKEN') },
    }
  }
  const post = (path: string, run: (body: JsonBody) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 65_536))) },
  })
  const needName = (body: JsonBody): string => {
    const name = text(body.name)
    if (!/^[A-Za-z_][A-Za-z0-9_]{1,79}$/.test(name)) throw new RequestError('A name has only letters, digits and _, for example WEATHER_KEY.')
    if (herOwn(name) !== undefined) throw new RequestError('This one she looks after herself.')
    return name
  }

  return [
    http.register({ kind: 'exact', method: 'GET', path: '/api/keys', auth: 'required', handler: async (_req, res) => { await sendJson(res, read) } }),
    post('/api/keys/save', (body) => {
      const name = needName(body)
      const value = text(body.value)
      if (value === '') throw new RequestError('Paste the key first.')
      if (/[\r\n]/.test(value)) throw new RequestError('A key stands in one line. Copy it again.')
      if (name.endsWith('_URL') && !/^https?:\/\/[^\s/]+/.test(value)) throw new RequestError('An address starts with http:// or https://.')
      vault().setSecret(name, value)
      return {}
    }),
    post('/api/keys/remove', (body) => {
      const name = needName(body)
      const removed = vault().deleteSecret(name)
      if (!removed && vault().has(name)) throw new RequestError(ON_SERVER)
      return { removed }
    }),

    /** Home Assistant is asked for its devices first. What it refuses isn't kept. */
    post('/api/keys/home', async (body) => {
      const names = ['HOME_ASSISTANT_URL', 'HOME_ASSISTANT_TOKEN'] as const
      const wanted = [text(body.address).replace(/\/+$/, ''), text(body.token)]
      if (wanted[0] === '') {
        for (const name of names) vault().deleteSecret(name)
        if (names.every(name => vault().has(name))) throw new RequestError(ON_SERVER)
        return { words: 'She no longer reaches your home.' }
      }
      if (!/^https?:\/\/[^\s/]+/.test(wanted[0] ?? '')) throw new RequestError('An address starts with http:// or https://.')
      if (wanted[1] === '' && !vault().has(names[1])) throw new RequestError('Paste the token first.')
      const before = names.map(name => vault().listVaultKeys().includes(name) ? vault().resolve(name) : undefined)
      names.forEach((name, i) => { if (wanted[i]) vault().setSecret(name, wanted[i]) })
      const answer = await kernel.require<NyxMeshService>('mesh').controlIot({ mode: 'list_states' })
        .catch((error: unknown) => ({ ok: false, status: 0, output: error instanceof Error ? error.message : String(error) })) as { ok: boolean, status: number }
      if (answer.ok) return { words: 'It works. She sees your home now.' }
      names.forEach((name, i) => { const old = before[i]; if (old === undefined) vault().deleteSecret(name); else vault().setSecret(name, old) })
      throw new RequestError(answer.status === 401 || answer.status === 403 ? 'Home Assistant refused the token. Make a new one there and copy it whole.' : 'Your server can\'t reach Home Assistant at this address.')
    }),
  ]
}

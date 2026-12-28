/**
 * The keys that are saved on the server: their names, never their values.
 * @module @nyx-os/web/keys-routes
 */

import type { NyxForgeService } from '@nyx-os/forge'
import type { AbilityRegistry, CredentialsVault, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import type { NyxRouterService } from '@nyx-os/router'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

/** From when she could use a personal plan. Nothing reads these any more, and the owner can remove them. */
const OLD_SIGN_INS = ['ANTHROPIC_OAUTH_TOKEN', 'OPENAI_OAUTH_TOKEN', 'XAI_OAUTH_TOKEN', 'COPILOT_GITHUB_TOKEN', 'GITHUB_COPILOT_TOKEN', 'GITHUB_COPILOT_OAUTH_TOKEN', 'NYX_OAUTH_META_GITHUB_COPILOT']
/** What she made herself. Each of these belongs to something else, and goes when that is removed. */
const HERS: readonly (readonly [RegExp, string])[] = [
  [/^ACCOUNT_X_/, 'Your account at X'],
  [/^ACCOUNT_/, 'A mail or calendar account'],
  [/^PLUGIN_/, 'A plugin'],
  [/^(?:NYX_(?:STT|TTS|REALTIME)_API_KEY(?:_URL)?|NYX_REALTIME_(?:URL|MODEL|VOICE)|NYX_TTS_VOICE|SOVEREIGN_(?:STT_MODEL|TTS_MODEL|PC_STT_URL|TTS_URL))$/, 'Voice settings'],
  [/^NYX_PC_KEY_/, 'A computer that you connected'],
  [/^(?:VAPID_|WEB_PUSH_)/, 'Alerts on your devices'],
  [/^NYX_SHARE_SECRET$/, 'Links to things that you shared'],
  [/^(?:NYX_AUTH_TOKEN|SOVEREIGN_AUTH_TOKEN|SOVEREIGN_MESH_SECRET|NYX_MASTER_KEY)$/, 'Device connections'],
]
/** From when she could switch things at home. They stay in the vault for a way back, and nothing here uses them. */
const LEFT_OVER: ReadonlySet<string> = new Set(['HOME_ASSISTANT_URL', 'HOME_ASSISTANT_TOKEN'])
const ON_SERVER = 'This key stands in the settings file on your server, so it can only be removed there.'
const herOwn = (name: string): string | undefined => HERS.find(([pattern]) => pattern.test(name))?.[1]

export function registerKeyRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const vault = (): CredentialsVault => kernel.require<CredentialsVault>('vault')

  /** Every key that some ability of hers can use, with its label, and what belongs to the owner's own speech server. */
  const names = (): ReadonlyMap<string, string> => new Map([
    ['SOVEREIGN_PC_LLM_API_KEY', 'Legacy PC key'],
    ...OLD_SIGN_INS.map((name): [string, string] => [name, 'An old plan sign-in, not used any more']),
    ...kernel.get<AbilityRegistry>('abilities')?.keys().map(({ name, label }): [string, string] => [name, label]) ?? [],
  ])

  const labelOf = (name: string): string => {
    if (!name.startsWith('ACCOUNT_') || name.startsWith('ACCOUNT_X_')) return herOwn(name) ?? names().get(name) ?? kernel.get<NyxRouterService>('router')?.listCustomProviders().find(item => item.apiKeyEnv === name)?.name ?? name
    const account = kernel.get<NyxForgeService>('forge')?.accounts.list().find(item => `ACCOUNT_${item.id.toUpperCase()}` === name)
    return account === undefined ? 'A mail or calendar account' : account.address || account.label
  }
  const read = (): object => {
    const saved = vault().listVaultKeys().filter(name => !LEFT_OVER.has(name))
    const onServer = vault().listSecretStatus([...names().keys()])
      .filter(item => item.configured && item.source !== 'vault' && herOwn(item.key) === undefined).map(item => item.key)
    const show = (name: string): object => ({ name, label: labelOf(name) })
    return {
      keys: saved.filter(name => herOwn(name) === undefined).map(show),
      onServer: onServer.map(show),
      hers: [...new Set(saved.filter(name => herOwn(name) !== undefined).map(labelOf))],
    }
  }
  const post = (path: string, run: (body: JsonBody) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 65_536))) },
  })
  const needName = (body: JsonBody): string => {
    const name = text(body.name)
    if (!/^[A-Za-z_][A-Za-z0-9_]{1,79}$/.test(name)) throw new RequestError('A name has only letters, digits and _, for example WEATHER_KEY.')
    if (herOwn(name) !== undefined) throw new RequestError('Nyx manages this key.')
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
  ]
}

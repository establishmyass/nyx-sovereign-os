/**
 * The keys that are saved on the server: their names, never their values. Also the two that her smart home needs.
 * @module @nyx-os/web/keys-routes
 */

import type { NyxForgeService } from '@nyx-os/forge'
import type { AbilityRegistry, CredentialsVault, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import type { NyxMeshService } from '@nyx-os/mesh'
import type { NyxRouterService } from '@nyx-os/router'
import { wants } from './ability-routes.ts'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

/** From when she could use a personal plan. Nothing reads these any more, and the owner can remove them. */
const OLD_SIGN_INS = ['ANTHROPIC_OAUTH_TOKEN', 'OPENAI_OAUTH_TOKEN', 'XAI_OAUTH_TOKEN', 'COPILOT_GITHUB_TOKEN', 'GITHUB_COPILOT_TOKEN', 'GITHUB_COPILOT_OAUTH_TOKEN', 'NYX_OAUTH_META_GITHUB_COPILOT']
/** What she made herself. Each of these belongs to something else, and goes when that is removed. */
const HERS: readonly (readonly [RegExp, string])[] = [
  [/^ACCOUNT_X_/, 'Your account at X'],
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

  /** Every key that some ability of hers can use, with its label. */
  const names = (): ReadonlyMap<string, string> => new Map([
    ...OLD_SIGN_INS.map((name): [string, string] => [name, 'An old plan sign-in, not used any more']),
    ...kernel.get<AbilityRegistry>('abilities')?.keys().map(({ name, label }): [string, string] => [name, label]) ?? [],
  ])

  const labelOf = (name: string): string => {
    if (!name.startsWith('ACCOUNT_') || name.startsWith('ACCOUNT_X_')) return herOwn(name) ?? names().get(name) ?? kernel.get<NyxRouterService>('router')?.listCustomProviders().find(item => item.apiKeyEnv === name)?.name ?? name
    const account = kernel.get<NyxForgeService>('forge')?.accounts.list().find(item => `ACCOUNT_${item.id.toUpperCase()}` === name)
    return account === undefined ? 'A mail or calendar account' : account.address || account.label
  }
  const read = (): object => {
    const saved = vault().listVaultKeys()
    const onServer = vault().listSecretStatus([...names().keys()])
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
      if (answer.ok) wants(kernel, 'home')
      if (answer.ok) return { words: 'It works. She sees your home now.' }
      names.forEach((name, i) => { const old = before[i]; if (old === undefined) vault().deleteSecret(name); else vault().setSecret(name, old) })
      throw new RequestError(answer.status === 401 || answer.status === 403 ? 'Home Assistant refused the token. Make a new one there and copy it whole.' : 'Your server can\'t reach Home Assistant at this address.')
    }),
  ]
}

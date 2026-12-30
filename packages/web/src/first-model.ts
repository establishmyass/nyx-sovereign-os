/** A single, explicit recipient for a new home. Nothing private is included in a trial. */
import { randomUUID } from 'node:crypto'
import type { CredentialsVault } from '@nyx-os/kernel'
import { findCatalogModel, splitRoute, type NyxLlmService, type ResolvedEndpoint } from '@nyx-os/llm'
import { ratesForInput, type NyxRouterService } from '@nyx-os/router'
import { RequestError, text, type JsonBody } from './json-route.ts'
import { PROVIDER_TIERS, selectionEffort } from './model-choice.ts'

/** No credentials, query strings or private paths in the recipient label. */
function origin(address: string): string {
  try {
    const url = new URL(address)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) return url.origin
  } catch { /* Invalid server setting. */ }
  throw new RequestError('Check the server address. Do not include credentials or query parameters.')
}

/** Use the same protocol and credential checks for first setup and subsequent custom providers. */
export function customEndpoint(body: JsonBody, protectedConnection = false): Required<Pick<ResolvedEndpoint, 'protocol' | 'baseUrl'>> {
  const protocol = body.protocol ?? 'openai'
  if (protocol !== 'openai' && protocol !== 'anthropic' && protocol !== 'gemini') throw new RequestError('Choose a supported API protocol.')
  const address = text(body.address).replace(/\/+$/, '')
  if (!/^https?:\/\/[^\s/]+/i.test(address)) throw new RequestError('An address starts with http:// or https://.')
  const host = new URL(origin(address))
  if ((protectedConnection || text(body.key)) && host.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(host.hostname)) throw new RequestError('Use HTTPS to send a key to another computer.')
  const baseUrl = protocol === 'openai' ? address.replace(/\/chat\/completions$/, '')
    : protocol === 'anthropic' ? address.replace(/\/v1\/messages$/, '/v1') : address
  return { protocol, baseUrl }
}

export function checkModelId(model: string): void {
  if (!model || model.length > 200 || /[\s?#\\\p{Cc}]/u.test(model)) throw new RequestError('Choose a model or enter its ID.')
}

export function modelOptions(llm: NyxLlmService): object[] {
  const statuses = llm.listProviderStatuses()
  return PROVIDER_TIERS.flatMap(({ provider, label, key, fast }) => {
    const status = statuses.find(item => item.id === provider)
    if (!status || !key) return []
    let recipient = ''
    try { recipient = origin(status.baseUrl) } catch { /* Unusable address. */ }
    const preferred = splitRoute(fast).model
    const ids = new Set([preferred, ...status.models.map(item => item.id).filter(id => !/embed|whisper|tts|rerank|moderation|image|audio|speech|^gemini-(?:live|decision)/i.test(id))])
    const models = [...ids].slice(0, 300).map(id => {
      const spec = findCatalogModel(provider, id)
      if (!spec || spec.inputPerMillion <= 0) return { id }
      const base = { id, input: spec.inputPerMillion, output: spec.outputPerMillion }
      if (!spec.longContext) return base
      const { fromInputTokens } = spec.longContext
      const rates = ratesForInput(spec, fromInputTokens)
      return { ...base, longContext: { fromInputTokens, input: rates.inputPerMillion, output: rates.outputPerMillion } }
    })
    return [{ id: provider, label, configured: status.configured, page: status.keysUrl ?? '', recipient, models }]
  })
}

/** A candidate is not installed until it has answered. No saved key is sent to an entered address. */
export async function connectModel(body: JsonBody, llm: NyxLlmService, vault: CredentialsVault, router: NyxRouterService): Promise<string> {
  const selected = text(body.provider)
  const model = text(body.model)
  const key = text(body.key)
  checkModelId(model)
  if (/\s/.test(key)) throw new RequestError('A key has no spaces in it. Copy it again.')
  const custom = selected === 'compatible' ? customEndpoint(body) : undefined
  const id = custom ? `own-${randomUUID().slice(0, 12)}` : selected
  const route = `${id}/${model}`
  const before = JSON.stringify(router.listRoleRoutes())
  let endpoint: ResolvedEndpoint
  let name: string
  if (custom) {
    const { baseUrl, protocol } = custom
    name = `${id.toUpperCase().replaceAll('-', '_')}_API_KEY`
    endpoint = { provider: id, model, baseUrl, protocol, ...(key ? { apiKey: key } : {}) }
  } else {
    const pair = PROVIDER_TIERS.find(item => item.provider === selected)
    if (!pair?.key) throw new RequestError('Unknown provider.')
    name = pair.key
    const current = await llm.resolveEndpoint(route, true)
    if (origin(current.baseUrl) !== text(body.recipient) || current.model !== model) throw new RequestError('The destination changed. Refresh and check it again.')
    if (!key && !current.apiKey) throw new RequestError('Paste the key first.')
    endpoint = key ? { ...current, apiKey: key } : current
  }
  const effort = selectionEffort(route)
  const result = await llm.tryRoute(route, { endpoint, ...(effort ? { effort } : {}) })
  if (!result.works) {
    // A third-party response can contain reflected secrets. Never echo raw diagnostics.
    if (result.problem.kind === 'other') throw new RequestError('No reply. Check the address and model ID.')
    throw new RequestError(result.problem.words)
  }
  if (before !== JSON.stringify(router.listRoleRoutes()) || (!custom && (await llm.resolveEndpoint(route, true)).baseUrl !== endpoint.baseUrl)) {
    throw new RequestError('The destination changed. Refresh and check it again.', 409)
  }
  const previous = vault.listVaultKeys().includes(name) ? vault.resolve(name) : undefined
  try {
    if (key) vault.setSecret(name, key)
    if (custom) router.upsertCustomProvider({
      id, name: text(body.name).replace(/\s+/g, ' ').slice(0, 40) || new URL(endpoint.baseUrl).host,
      protocol: custom.protocol, baseUrl: custom.baseUrl,
      models: [model], ...(key ? { apiKeyEnv: name } : {}), flatRatePlan: false,
    })
    router.useOnly(route, effort)
  } catch (error) {
    if (custom) router.removeCustomProvider(id)
    if (key) {
      if (previous === undefined) vault.deleteSecret(name)
      else vault.setSecret(name, previous)
    }
    throw error
  }
  return route
}

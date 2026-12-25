/**
 * Her plugins, for the owner to see, add, switch off and remove. A plugin counts as added only when it answered with
 * its tools. Where a service lets the owner sign in, that is all there is to do.
 * @module @nyx-os/web/plugin-routes
 */

import type { ServerResponse } from 'node:http'
import { PluginHttpError, PluginSignIns, SignInProblem, sanitizeMcpSlug, whoSheIs, type McpServerConfig, type McpServerRecord, type McpTransportKind, type NyxForgeService } from '@nyx-os/forge'
import { isLocalHost, publicAddress, writeJson, type CredentialsVault, type Disposer, type NyxHttpServer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { PLUGIN_PICKS } from './ready-made.ts'

/** Where the owner's browser comes back to from a service. */
const WAY_BACK = '/plugin-signed-in'
/** Says who she is, for services that read it at an address instead of keeping a list. */
const WHO_SHE_IS = '/plugin-client.json'
const MOST = 40

/** What the owner pasted, understood. `asks` are the values that they still have to fill in. */
export interface PastedPlugin {
  readonly name: string
  readonly transport: McpTransportKind
  readonly address?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly headers?: Readonly<Record<string, string>>
  readonly asks: readonly string[]
}

/** A value that the guide of a plugin leaves open, such as `<YOUR_TOKEN>` or `ntn_****`. */
const isBlank = (value: string): boolean => value.trim() === '' || /<[^>]*>|\$\{[^}]*\}|\*{3,}|\byour[-_ ]|_here\b|^x{3,}$|\.\.\.$/i.test(value)

/** A command as a guide shows it, in its words. Nothing in it is run by a shell. */
export function wordsOfCommand(line: string): string[] {
  const found = line.replace(/\\\r?\n/g, ' ').matchAll(/(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s"']+))(\s|$)?/g)
  const words: string[] = []
  let isOpen = false
  for (const [, double, single, plain, end] of found) {
    const part = double?.replace(/\\(.)/g, '$1') ?? single ?? plain ?? ''
    if (isOpen) words[words.length - 1] += part
    else words.push(part)
    isOpen = end === undefined
  }
  return words
}

const texts = (value: unknown): Record<string, string> => Object.fromEntries(Object.entries(typeof value === 'object' && value !== null ? value : {}).map(([key, item]) => [key, String(item)]))

/** The name of a program's package, for a plugin without a name: `@todoist/mcp` is "todoist". */
function nameOf(words: readonly string[]): string {
  const pack = words.find((word, index) => index > 0 && !word.startsWith('-') && /[a-z]/i.test(word)) ?? words[0] ?? 'plugin'
  const [scope, own = ''] = pack.startsWith('@') ? pack.slice(1).split('/') : ['', pack.split(/[/\\]/).at(-1) ?? pack]
  const plain = own.replace(/@.*$/, '').replace(/(?:^|[-_])(?:mcp|server)(?=$|[-_])/gi, '').replace(/^[-_]+|[-_]+$/g, '')
  return plain || scope || 'plugin'
}

/** An address, a command, or the block of settings that most plugins show in their guide. */
export function readPasted(pasted: string): PastedPlugin {
  const said = pasted.trim()
  if (said.startsWith('{') || /^"[^"]+"\s*:\s*\{/.test(said)) {
    let block: Record<string, unknown>
    try {
      block = JSON.parse(said.startsWith('{') ? said : `{${said.replace(/,\s*$/, '')}}`) as Record<string, unknown>
    } catch {
      throw new RequestError('This block isn\'t whole. Copy it once more, from the first { to the last }.')
    }
    const all = (block.mcpServers ?? block.servers ?? (typeof block.mcp === 'object' && block.mcp !== null ? (block.mcp as Record<string, unknown>).servers : undefined) ?? block) as Record<string, unknown>
    const [name, one] = 'command' in all || 'url' in all ? ['', all] : Object.entries(all)[0] ?? ['', {}]
    const { command, args, env, url, headers } = (one ?? {}) as Record<string, unknown>
    if (typeof url === 'string') return { name: name || new URL(url).hostname, transport: 'http', address: url, headers: texts(headers), asks: Object.entries(texts(headers)).filter(([, value]) => isBlank(value)).map(([key]) => key) }
    if (typeof command !== 'string') throw new RequestError('She finds no address and no command in this block.')
    const words = Array.isArray(args) ? args.map(String) : []
    return { name: name || nameOf([command, ...words]), transport: 'stdio', command, args: words, env: texts(env), asks: Object.entries(texts(env)).filter(([, value]) => isBlank(value)).map(([key]) => key) }
  }
  // Also the address in the middle of a command for another assistant, as in "mcp add … https://…".
  const address = /^https?:\/\/\S+$/i.exec(said)?.[0] ?? (/\bmcp(?:-remote)?\b.*\bhttps?:\/\//is.test(said) ? /https?:\/\/[^\s"']+/i.exec(said)?.[0] : undefined)
  if (address !== undefined) {
    if (!URL.canParse(address)) throw new RequestError('That is no whole address.')
    return { name: new URL(address).hostname.replace(/^(?:www|mcp|api|ai)\./, '').split('.')[0] ?? 'plugin', transport: 'http', address, headers: {}, asks: [] }
  }
  const words = wordsOfCommand(said)
  const env: Record<string, string> = {}
  for (let set = /^([A-Za-z_]\w*)=(.*)$/s.exec(words[0] ?? ''); set !== null; set = /^([A-Za-z_]\w*)=(.*)$/s.exec(words[0] ?? '')) {
    env[set[1] ?? ''] = set[2] ?? ''
    words.shift()
  }
  const [command, ...args] = words
  if (command === undefined || !/^[\w@./\\:-]+$/.test(command)) throw new RequestError('Paste an address, a command, or the block from the plugin\'s guide.')
  return { name: nameOf(words), transport: 'stdio', command, args, env, asks: Object.entries(env).filter(([, value]) => isBlank(value)).map(([key]) => key) }
}

/** What went wrong with a plugin, in words that say what to do. */
export function wordsForTrouble(error: unknown, label: string): string {
  if (error instanceof RequestError || error instanceof SignInProblem) return error.message
  const said = error instanceof Error ? error.message : String(error)
  const code = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code ?? (error as { code?: string }).code ?? '' : ''
  const status = error instanceof PluginHttpError ? error.status : 0
  if (status === 401) return `${label} asks for a token, or refused this one.`
  if (status === 403) return `${label} says that this token may not do that.`
  if (status === 404 || status === 405) return `Nothing at this address answers as a plugin. Look at the address in the guide of ${label} again.`
  if (status === 429) return `${label} says that it was asked too often. Try it again in a few minutes.`
  if (status >= 500) return `${label} has trouble itself right now. Try it again later.`
  if (/ENOTFOUND|EAI_AGAIN/.test(code + said)) return 'There is no such address, or the server has no internet right now.'
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH/.test(code + said)) return `Nobody answers at the address of ${label}.`
  if (error instanceof Error && error.name === 'TimeoutError') return `${label} gave no answer in time.`
  if (error instanceof SyntaxError) return `Nothing at this address answers as a plugin. Look at the address in the guide of ${label} again.`
  if (/spawn (\S+) ENOENT/.test(said)) return `There is no program "${/spawn (\S+) ENOENT/.exec(said)?.[1] ?? ''}" on her server.`
  return said
}

const firstWords = (about: string): string => {
  const line = about.replace(/\s+/g, ' ').trim()
  return line.length <= 160 ? line : `${line.slice(0, 159).replace(/\s+\S*$/, '')}…`
}

export function registerPluginRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const forge = (): NyxForgeService => kernel.require<NyxForgeService>('forge')
  const vault = (): CredentialsVault => kernel.require<CredentialsVault>('vault')
  const post = (path: string, run: (body: JsonBody, origin: string) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 65_536), req.headers.origin ?? '')) },
  })

  /** What waits for the owner to come back from a service, and how it ended. */
  const waiting = new Map<string, { readonly name: string, readonly config: McpServerConfig, readonly since: number }>()
  const ended = new Map<string, { readonly plugin?: object, readonly problem?: string }>()
  const listeners = new Map<string, () => void>()

  const labelOf = (plugin: McpServerRecord): string => plugin.config.label ?? plugin.name
  const show = (plugin: McpServerRecord): object => {
    const { config, enabled, lastError, tools, transport } = plugin
    const isSignedOut = config.isSignedIn === true && lastError.includes(' 401 ')
    const address = transport === 'http' ? vault().resolve(addressName(plugin.name)) ?? config.url ?? '' : ''
    return {
      id: plugin.name, name: labelOf(plugin),
      state: !enabled ? 'off' : lastError === '' ? 'works' : isSignedOut ? 'signed-out' : 'broken',
      words: lastError === '' ? '' : isSignedOut ? 'Your sign-in there ran out.' : wordsForTrouble(errorFrom(lastError), labelOf(plugin)),
      where: transport === 'http' ? URL.canParse(address) ? new URL(address).host : '' : [config.command, ...config.args ?? []].join(' '),
      isProgram: transport === 'stdio', isSignedIn: config.isSignedIn === true, pick: PLUGIN_PICKS.find(item => item.address === config.url)?.id ?? '',
      tools: tools.map(tool => ({ name: tool.name, about: firstWords(tool.description) })),
    }
  }

  /** A name that no other plugin has. Adding the same service again changes the one from before. */
  const freeName = (wanted: string, isSame: (plugin: McpServerRecord) => boolean): string => {
    const slug = sanitizeMcpSlug(wanted)
    const all = forge().listMcpServers()
    const same = all.find(isSame)
    if (same !== undefined) return same.name
    if (all.length >= MOST) throw new RequestError('These are enough plugins. Remove one that you don\'t need.')
    let free = slug
    for (let i = 2; all.some(item => item.name === free); i += 1) free = `${slug.slice(0, 28)}_${i}`
    return free
  }

  /** Try a plugin with new keys. When it doesn't work, the keys from before are back. */
  async function connectWith(name: string, transport: McpTransportKind, config: McpServerConfig, secrets: Readonly<Record<string, string>>): Promise<McpServerRecord> {
    const before = Object.keys(secrets).map(key => [key, vault().resolve(key)] as const)
    for (const [key, value] of Object.entries(secrets)) vault().setSecret(key, value)
    try {
      return await forge().connectMcpServer({ name, transport, config })
    } catch (error) {
      for (const [key, value] of before) if (value === undefined) vault().deleteSecret(key)
      else vault().setSecret(key, value)
      throw error
    }
  }

  /** The address that the owner's browser is on. A service sends it back there. */
  const wayBack = (origin: string): string => {
    const here = URL.canParse(origin) ? new URL(origin) : undefined
    if (here !== undefined && (here.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(here.hostname))) return here.origin
    const own = publicAddress(kernel.get<SettingsStore>('settings'), vault().resolve('NYX_PUBLIC_URL')) ?? ''
    if (!own.startsWith('https:')) throw new RequestError('To sign in at a service, open her at her own address first. Services send you back only to an address with https.')
    return own
  }

  async function add(body: JsonBody, origin: string): Promise<object> {
    const pick = PLUGIN_PICKS.find(item => item.id === body.pick)
    if (body.pick !== undefined && pick === undefined) throw new RequestError('There is no such plugin.')
    const pasted = pick === undefined ? readPasted(text(body.pasted).slice(0, 20_000)) : undefined
    const label = pick?.name ?? (text(body.name).replace(/\s+/g, ' ').slice(0, 40) || tidy(pasted?.name ?? 'Plugin'))
    const token = text(body.token)
    if (/\s/.test(token)) throw new RequestError('A token has no spaces in it. Copy it again.')
    const given = texts(body.values)
    const missing = (pasted?.asks ?? []).filter(key => (given[key] ?? '').trim() === '')
    if (missing.length > 0) return { asks: missing, name: label }
    return pasted?.transport === 'stdio' ? addProgram(pasted, label, given, body.isSure === true) : addService(pick?.address ?? pasted?.address ?? '', pick?.how, label, token, { ...pasted?.headers, ...only(given, Object.keys(pasted?.headers ?? {})) }, origin)
  }

  async function addProgram(pasted: PastedPlugin, label: string, given: Readonly<Record<string, string>>, isSure: boolean): Promise<object> {
    const line = [pasted.command, ...pasted.args ?? []].join(' ')
    if (!isSure) return { sure: line, name: label }
    const name = freeName(label, plugin => plugin.transport === 'stdio' && [plugin.config.command, ...plugin.config.args ?? []].join(' ') === line)
    const secrets: Record<string, string> = {}
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries({ ...pasted.env, ...only(given, Object.keys(pasted.env ?? {})) })) {
      const secret = `PLUGIN_${name}_${key}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_')
      secrets[secret] = value.trim()
      env[key] = `{{secret:${secret}}}`
    }
    // The first start may have to fetch the program.
    const config: McpServerConfig = { label, command: pasted.command ?? '', args: pasted.args ?? [], env, timeoutMs: 120_000 }
    return { plugin: show(await connectWith(name, 'stdio', config, secrets)) }
  }

  async function addService(typed: string, how: 'sign-in' | 'token' | undefined, label: string, token: string, own: Readonly<Record<string, string>>, origin: string): Promise<object> {
    const address = URL.canParse(typed) ? new URL(typed) : undefined
    if (address === undefined || address.protocol !== 'https:' && !(address.protocol === 'http:' && isLocalHost(address.hostname))) throw new RequestError('An address on the internet starts with https://.')
    const isPick = how !== undefined
    const name = freeName(label, plugin => plugin.config.url === address.href || vault().resolve(addressName(plugin.name)) === address.href)
    if (how === 'token' && token === '' && !vault().has(PluginSignIns.tokenName(name))) throw new RequestError('Paste the token first.')
    const secrets: Record<string, string> = {}
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(own)) {
      const secret = `PLUGIN_${name}_${key}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_')
      secrets[secret] = value.trim()
      headers[key] = `{{secret:${secret}}}`
    }
    if (token !== '') secrets[PluginSignIns.tokenName(name)] = token.replace(/^Bearer\s+/i, '')
    if (token !== '' || how === 'token') headers.Authorization = `Bearer {{secret:${PluginSignIns.tokenName(name)}}}`
    // An address of one's own often has a key in it, so it is kept like one.
    if (!isPick) secrets[addressName(name)] = address.href
    const config: McpServerConfig = { label, isOwnersChoice: true, url: isPick ? address.href : `{{secret:${addressName(name)}}}`, headers }
    try {
      return { plugin: show(await connectWith(name, 'http', config, secrets)) }
    } catch (error) {
      const asksToSignIn = error instanceof PluginHttpError && error.status === 401 && headers.Authorization === undefined && how !== 'token'
      if (!asksToSignIn) throw error
      const back = wayBack(origin)
      const { url, state } = await forge().beginPluginSignIn({
        name, address, challenge: error.challenge, returnTo: `${back}${WAY_BACK}`,
        ...(back.startsWith('https:') ? { clientPage: `${back}${WHO_SHE_IS}` } : {}),
      })
      for (const [key, item] of waiting) if (item.name === name || Date.now() - item.since > 15 * 60_000) { waiting.delete(key); ended.delete(key) }
      if (!isPick) vault().setSecret(addressName(name), address.href)
      waiting.set(state, { name, since: Date.now(), config: { ...config, isSignedIn: true, headers: { ...headers, Authorization: `Bearer {{secret:${PluginSignIns.tokenName(name)}}}` } } })
      return { signIn: { url, state, host: new URL(url).host }, name: label }
    }
  }

  /** The owner is back from the service. */
  async function finish(url: URL): Promise<{ readonly words: string, readonly isGood: boolean }> {
    const state = url.searchParams.get('state') ?? ''
    const open = waiting.get(state)
    const label = open?.config.label ?? 'The service'
    let end: { readonly plugin?: object, readonly problem?: string }
    try {
      const name = await forge().finishPluginSignIn({ state, code: url.searchParams.get('code') ?? '', error: url.searchParams.get('error') ?? '', issuer: url.searchParams.get('iss') ?? '' })
      if (open === undefined) throw new SignInProblem('This sign-in is too old. Press "Connect" once more.')
      end = { plugin: show(await forge().connectMcpServer({ name, transport: 'http', config: open.config })) }
    } catch (error) {
      end = { problem: wordsForTrouble(error, label) }
    }
    waiting.delete(state)
    if (open !== undefined) ended.set(state, end)
    listeners.get(state)?.()
    return end.problem === undefined ? { words: `${label} is connected.`, isGood: true } : { words: end.problem, isGood: false }
  }

  return [
    http.register({ kind: 'exact', method: 'GET', path: '/api/plugins', auth: 'required', handler: async (_req, res) => {
      await sendJson(res, () => {
        const plugins = forge().listMcpServers()
        return { plugins: plugins.map(show), picks: PLUGIN_PICKS.map(({ address, ...pick }) => ({ ...pick, isAdded: plugins.some(plugin => plugin.config.url === address) })) }
      })
    } }),
    post('/api/plugins/add', async (body, origin) => {
      try {
        return await add(body, origin)
      } catch (error) {
        throw error instanceof RequestError ? error : new RequestError(wordsForTrouble(error, PLUGIN_PICKS.find(item => item.id === body.pick)?.name ?? (text(body.name) || 'The plugin')))
      }
    }),
    /** Wait up to 20 seconds for the owner to come back from the service. The app asks again until it happened. */
    post('/api/plugins/wait', async (body) => {
      const state = text(body.state)
      if (waiting.has(state)) await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 20_000)
        listeners.set(state, () => { clearTimeout(timer); resolve() })
      }).finally(() => { listeners.delete(state) })
      const end = ended.get(state)
      if (end === undefined && !waiting.has(state)) throw new RequestError('This took too long. Press "Connect" once more.')
      return end ?? { plugin: null }
    }),
    post('/api/plugins/try', async body => ({ plugin: show(await forge().syncMcpServer(known(text(body.id)).name)) })),
    post('/api/plugins/switch', async body => ({ plugin: show(await forge().switchMcpServer(known(text(body.id)).name, body.isOn === true)) })),
    post('/api/plugins/remove', (body) => {
      const { name, config } = known(text(body.id))
      const own = [...JSON.stringify(config).matchAll(/\{\{secret:(PLUGIN_[A-Z0-9_]+)\}\}/g)].map(found => found[1] ?? '')
      for (const key of [...own, addressName(name)]) vault().deleteSecret(key)
      return { removed: forge().removeMcpServer(name) }
    }),
    http.register({ kind: 'exact', method: 'GET', path: WHO_SHE_IS, auth: 'anonymous', handler: (_req, res) => {
      const own = publicAddress(kernel.get<SettingsStore>('settings'), vault().resolve('NYX_PUBLIC_URL')) ?? ''
      writeJson(res, 200, { client_id: `${own}${WHO_SHE_IS}`, ...whoSheIs(`${own}${WAY_BACK}`) })
    } }),
    // Open to everybody, because the browser that comes back may be another one than hers, as on a phone with the app.
    // Only the owner can begin a sign-in, and its secret word counts once and for ten minutes.
    http.register({ kind: 'exact', method: 'GET', path: WAY_BACK, auth: 'anonymous', handler: async (req, res, url) => {
      const { words, isGood } = await finish(url)
      if (http.authenticate(req) !== undefined) {
        res.writeHead(303, { location: '/connections?part=plugins', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
        res.end()
        return
      }
      sayGoodbye(res, words, isGood, /(?:^|;\s*)nyx_lang=zh\b/.test(req.headers.cookie ?? '') || /^\s*zh\b/i.test(req.headers['accept-language'] ?? ''))
    } }),
  ]

  function known(id: string): McpServerRecord {
    const plugin = forge().listMcpServers().find(item => item.name === id)
    if (plugin === undefined) throw new RequestError('This plugin is gone.', 404)
    return plugin
  }
}

const addressName = (name: string): string => `PLUGIN_${name.toUpperCase()}_ADDRESS`
/** `home-assistant` as a name to read. */
const tidy = (name: string): string => { const plain = name.replace(/[-_]+/g, ' ').trim(); return plain.charAt(0).toUpperCase() + plain.slice(1) }
const only = (values: Readonly<Record<string, string>>, keys: readonly string[]): Record<string, string> => Object.fromEntries(keys.filter(key => (values[key] ?? '').trim() !== '').map(key => [key, values[key] ?? '']))
/** The error of an earlier try, of which only the words were kept. */
const errorFrom = (words: string): Error => { const status = /^The plugin answered (\d{3}) to/.exec(words)?.[1]; return status === undefined ? new Error(words) : new PluginHttpError(Number(status), '', '') }

/** For a browser that isn't signed in to her: how it ended, and that the owner can go back to the app. */
function sayGoodbye(res: ServerResponse, words: string, isGood: boolean, isZh: boolean): void {
  const plain = words.replace(/[&<>"]/g, char => `&#${char.charCodeAt(0)};`)
  const [title, about] = isZh ? [isGood ? '已连接' : '未能连接', '您可以关闭此页面，回到 Nyx。'] : [isGood ? 'Connected' : 'Not connected', 'You can close this page and go back to Nyx.']
  res.writeHead(isGood ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'; frame-ancestors \'none\'; base-uri \'none\'' })
  res.end(`<!doctype html><html lang="${isZh ? 'zh' : 'en'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>body{font:18px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-content:center;padding:24px;text-align:center;color:#1c1a22;background:#faf9fc}p{margin:.4em 0;max-width:30em}h1{font-size:28px;margin:0}@media(prefers-color-scheme:dark){body{color:#f2f0f7;background:#131118}}</style><h1>${title}</h1>${isZh && isGood ? '' : `<p>${plain}</p>`}<p>${about}</p>`)
}

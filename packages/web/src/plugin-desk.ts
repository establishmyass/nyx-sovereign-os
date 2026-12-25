/**
 * Adds her plugins, for the app and for the setup on the server. A plugin counts as added only when it answered with its
 * tools, and its keys are kept only then.
 * @module @nyx-os/web/plugin-desk
 */

import { PluginHttpError, PluginSignIns, SignInProblem, sanitizeMcpSlug, type McpServerConfig, type McpServerRecord, type McpTransportKind, type NyxForgeService } from '@nyx-os/forge'
import { isLocalHost, type CredentialsVault } from '@nyx-os/kernel'
import { RequestError, text, type JsonBody } from './json-route.ts'
import { PLUGIN_PICKS } from './ready-made.ts'

/** Where the owner's browser comes back to from a service. */
export const WAY_BACK = '/plugin-signed-in'
/** Says who she is, for services that read it at an address instead of keeping a list. */
export const WHO_SHE_IS = '/plugin-client.json'
const MOST = 40
const A_QUARTER_OF_AN_HOUR = 15 * 60_000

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

/** `mcp.linear.app` is "linear". */
const nameOfHost = (host: string): string => /^[\d.]+$|^\[/.test(host) ? 'plugin' : host.replace(/^(?:www|mcp|api|ai)\./, '').split('.')[0] ?? 'plugin'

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
    if (typeof url === 'string') {
      if (!URL.canParse(url)) throw new RequestError('That is no whole address.')
      return { name: name || nameOfHost(new URL(url).hostname), transport: 'http', address: url, headers: texts(headers), asks: Object.entries(texts(headers)).filter(([, value]) => isBlank(value)).map(([key]) => key) }
    }
    if (typeof command !== 'string') throw new RequestError('She finds no address and no command in this block.')
    const words = Array.isArray(args) ? args.map(String) : []
    return { name: name || nameOf([command, ...words]), transport: 'stdio', command, args: words, env: texts(env), asks: Object.entries(texts(env)).filter(([, value]) => isBlank(value)).map(([key]) => key) }
  }
  // Also the address in the middle of a command for another assistant, as in "mcp add … https://…".
  const address = /^https?:\/\/\S+$/i.exec(said)?.[0] ?? (/\bmcp(?:-remote)?\b.*\bhttps?:\/\//is.test(said) ? /https?:\/\/[^\s"']+/i.exec(said)?.[0] : undefined)
  if (address !== undefined) {
    if (!URL.canParse(address)) throw new RequestError('That is no whole address.')
    return { name: nameOfHost(new URL(address).hostname), transport: 'http', address, headers: {}, asks: [] }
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

/** One plugin, as the owner sees it. */
export interface PluginView {
  readonly id: string
  readonly name: string
  readonly state: 'works' | 'off' | 'signed-out' | 'broken'
  readonly words: string
  readonly where: string
  readonly isProgram: boolean
  readonly isSignedIn: boolean
  readonly pick: string
  readonly tools: readonly { readonly name: string, readonly about: string }[]
}

/** What is still to do before a plugin is there: values that only the owner has, their word for a program, or a sign-in. */
export interface AddAnswer {
  readonly name?: string
  readonly plugin?: PluginView
  readonly asks?: readonly string[]
  readonly sure?: string
  readonly signIn?: { readonly url: string, readonly state: string, readonly host: string }
}
export interface SignInEnd { readonly plugin?: PluginView, readonly problem?: string }

export class PluginDesk {
  private readonly forge: () => NyxForgeService
  private readonly vault: () => CredentialsVault
  /** What waits for the owner to come back from a service, and how it ended. */
  private readonly waiting = new Map<string, { readonly name: string, readonly config: McpServerConfig, readonly since: number, readonly address?: string }>()
  private readonly ended = new Map<string, SignInEnd>()
  private readonly listeners = new Map<string, () => void>()

  constructor(forge: () => NyxForgeService, vault: () => CredentialsVault) {
    this.forge = forge
    this.vault = vault
  }

  show(plugin: McpServerRecord): PluginView {
    const { config, enabled, lastError, tools, transport } = plugin
    const isSignedOut = config.isSignedIn === true && lastError.includes(' 401 ')
    const address = transport === 'http' ? this.vault().resolve(addressName(plugin.name)) ?? config.url ?? '' : ''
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
  private freeName(wanted: string, isSame: (plugin: McpServerRecord) => boolean): string {
    const slug = sanitizeMcpSlug(wanted)
    const all = this.forge().listMcpServers()
    const same = all.find(isSame)
    if (same !== undefined) return same.name
    if (all.length >= MOST) throw new RequestError('These are enough plugins. Remove one that you don\'t need.')
    let free = slug
    for (let i = 2; all.some(item => item.name === free); i += 1) free = `${slug.slice(0, 28)}_${i}`
    return free
  }

  /** Try a plugin with new keys. When it doesn't work, the keys from before are back. */
  private async connectWith(name: string, transport: McpTransportKind, config: McpServerConfig, secrets: Readonly<Record<string, string>>): Promise<McpServerRecord> {
    const before = Object.keys(secrets).map(key => [key, this.vault().resolve(key)] as const)
    for (const [key, value] of Object.entries(secrets)) this.vault().setSecret(key, value)
    try {
      return await this.forge().connectMcpServer({ name, transport, config })
    } catch (error) {
      for (const [key, value] of before) if (value === undefined) this.vault().deleteSecret(key)
      else this.vault().setSecret(key, value)
      throw error
    }
  }

  /** @param wayBack where a service may send the owner back to. Without it, only plugins without a sign-in work. */
  async add(body: JsonBody, wayBack?: () => string): Promise<AddAnswer> {
    const pick = PLUGIN_PICKS.find(item => item.id === body.pick)
    if (body.pick !== undefined && pick === undefined) throw new RequestError('There is no such plugin.')
    const pasted = pick === undefined ? readPasted(text(body.pasted).slice(0, 20_000)) : undefined
    const label = pick?.name ?? (text(body.name).replace(/\s+/g, ' ').slice(0, 40) || tidy(pasted?.name ?? 'Plugin'))
    const token = text(body.token)
    if (/\s/.test(token)) throw new RequestError('A token has no spaces in it. Copy it again.')
    const given = texts(body.values)
    const missing = (pasted?.asks ?? []).filter(key => (given[key] ?? '').trim() === '')
    if (missing.length > 0) return { asks: missing, name: label }
    return pasted?.transport === 'stdio' ? this.addProgram(pasted, label, given, body.isSure === true) : this.addService(pick?.address ?? pasted?.address ?? '', pick?.how, label, token, { ...pasted?.headers, ...only(given, Object.keys(pasted?.headers ?? {})) }, wayBack)
  }

  private async addProgram(pasted: PastedPlugin, label: string, given: Readonly<Record<string, string>>, isSure: boolean): Promise<AddAnswer> {
    const line = [pasted.command, ...pasted.args ?? []].join(' ')
    if (!isSure) return { sure: line, name: label }
    const name = this.freeName(label, plugin => plugin.transport === 'stdio' && [plugin.config.command, ...plugin.config.args ?? []].join(' ') === line)
    const secrets: Record<string, string> = {}
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries({ ...pasted.env, ...only(given, Object.keys(pasted.env ?? {})) })) {
      const secret = `PLUGIN_${name}_${key}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_')
      secrets[secret] = value.trim()
      env[key] = `{{secret:${secret}}}`
    }
    // The first start may have to fetch the program.
    const config: McpServerConfig = { label, command: pasted.command ?? '', args: pasted.args ?? [], env, timeoutMs: 120_000 }
    return { plugin: this.show(await this.connectWith(name, 'stdio', config, secrets)) }
  }

  private async addService(typed: string, how: 'sign-in' | 'token' | undefined, label: string, token: string, own: Readonly<Record<string, string>>, wayBack: (() => string) | undefined): Promise<AddAnswer> {
    const address = URL.canParse(typed) ? new URL(typed) : undefined
    if (address === undefined || address.protocol !== 'https:' && !(address.protocol === 'http:' && isLocalHost(address.hostname))) throw new RequestError('An address on the internet starts with https://.')
    const isPick = how !== undefined
    const name = this.freeName(label, plugin => plugin.config.url === address.href || this.vault().resolve(addressName(plugin.name)) === address.href)
    if (how === 'token' && token === '' && !this.vault().has(PluginSignIns.tokenName(name))) throw new RequestError('Paste the token first.')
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
      return { plugin: this.show(await this.connectWith(name, 'http', config, secrets)) }
    } catch (error) {
      const asksToSignIn = error instanceof PluginHttpError && error.status === 401 && headers.Authorization === undefined && how !== 'token'
      if (!asksToSignIn) throw error
      if (wayBack === undefined) throw new RequestError(`You sign in at ${label} in your browser. Add it in her app, under Connections, Plugins.`)
      const back = wayBack()
      const { url, state } = await this.forge().beginPluginSignIn({
        name, address, challenge: error.challenge, returnTo: `${back}${WAY_BACK}`,
        ...(back.startsWith('https:') ? { clientPage: `${back}${WHO_SHE_IS}` } : {}),
      })
      for (const [key, item] of this.waiting) if (item.name === name || Date.now() - item.since > A_QUARTER_OF_AN_HOUR) { this.waiting.delete(key); this.ended.delete(key) }
      this.waiting.set(state, { name, since: Date.now(), ...(isPick ? {} : { address: address.href }), config: { ...config, isSignedIn: true, headers: { ...headers, Authorization: `Bearer {{secret:${PluginSignIns.tokenName(name)}}}` } } })
      return { signIn: { url, state, host: new URL(url).host }, name: label }
    }
  }

  /** The owner is back from the service. */
  async finish(url: URL): Promise<{ readonly words: string, readonly isGood: boolean }> {
    const state = url.searchParams.get('state') ?? ''
    const open = this.waiting.get(state)
    const label = open?.config.label ?? 'The service'
    let end: SignInEnd
    try {
      const name = await this.forge().finishPluginSignIn({ state, code: url.searchParams.get('code') ?? '', error: url.searchParams.get('error') ?? '', issuer: url.searchParams.get('iss') ?? '' })
      if (open === undefined) throw new SignInProblem('This sign-in is too old. Press "Connect" once more.')
      if (open.address !== undefined) this.vault().setSecret(addressName(name), open.address)
      end = { plugin: this.show(await this.forge().connectMcpServer({ name, transport: 'http', config: open.config })) }
    } catch (error) {
      // Nothing stays of a plugin that never was there.
      if (open !== undefined && !this.forge().listMcpServers().some(plugin => plugin.name === open.name)) {
        this.vault().deleteSecret(addressName(open.name))
        this.forge().removeMcpServer(open.name)
      }
      end = { problem: wordsForTrouble(error, label) }
    }
    this.waiting.delete(state)
    if (open !== undefined) this.ended.set(state, end)
    this.listeners.get(state)?.()
    return end.problem === undefined ? { words: `${label} is connected.`, isGood: true } : { words: end.problem, isGood: false }
  }

  /** Wait up to 20 seconds for the owner to come back from the service. */
  async wait(state: string): Promise<SignInEnd | undefined> {
    if (this.waiting.has(state)) await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 20_000)
      this.listeners.set(state, () => { clearTimeout(timer); resolve() })
    }).finally(() => { this.listeners.delete(state) })
    const end = this.ended.get(state)
    if (end === undefined && !this.waiting.has(state)) throw new RequestError('This took too long. Press "Connect" once more.')
    return end
  }

  /** The plugin with this id. */
  known(id: string): McpServerRecord {
    const plugin = this.forge().listMcpServers().find(item => item.name === id)
    if (plugin === undefined) throw new RequestError('This plugin is gone.', 404)
    return plugin
  }

  /** Take a plugin out, with every key that only it had. */
  remove(id: string): boolean {
    const { name, config } = this.known(id)
    const own = [...JSON.stringify(config).matchAll(/\{\{secret:(PLUGIN_[A-Z0-9_]+)\}\}/g)].map(found => found[1] ?? '')
    for (const key of [...own, addressName(name)]) this.vault().deleteSecret(key)
    return this.forge().removeMcpServer(name)
  }
}

const labelOf = (plugin: McpServerRecord): string => plugin.config.label ?? plugin.name
const addressName = (name: string): string => `PLUGIN_${name.toUpperCase()}_ADDRESS`
/** `home-assistant` as a name to read. */
const tidy = (name: string): string => { const plain = name.replace(/[-_]+/g, ' ').trim(); return plain.charAt(0).toUpperCase() + plain.slice(1) }
const only = (values: Readonly<Record<string, string>>, keys: readonly string[]): Record<string, string> => Object.fromEntries(keys.filter(key => (values[key] ?? '').trim() !== '').map(key => [key, values[key] ?? '']))
/** The error of an earlier try, of which only the words were kept. */
const errorFrom = (words: string): Error => { const status = /^The plugin answered (\d{3}) to/.exec(words)?.[1]; return status === undefined ? new Error(words) : new PluginHttpError(Number(status), '', '') }

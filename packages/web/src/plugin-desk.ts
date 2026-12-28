/**
 * Adds her plugins, for the app and for the setup on the server. A plugin counts as added only when it answered with its
 * tools, and its keys are kept only then.
 * @module @nyx-os/web/plugin-desk
 */

import { PluginHttpError, PluginSignIns, SignInProblem, changedTools, isAtHome, pinOf, sanitizeMcpSlug, type McpServerConfig, type McpServerRecord, type McpToolDescriptor, type McpTransportKind, type NyxForgeService } from '@nyx-os/forge'
import type { CredentialsVault } from '@nyx-os/kernel'
import { RequestError, text, type JsonBody } from './json-route.ts'
import { PLUGIN_PICKS } from './ready-made.ts'

/** Where the owner's browser comes back to from a service. */
export const WAY_BACK = '/plugin-signed-in'
/** Says who she is, for services that read it at an address instead of keeping a list. */
export const WHO_SHE_IS = '/plugin-client.json'
const MOST = 40
/** So long a sign-in stays open. The services themselves allow about the same. */
const TEN_MINUTES = 10 * 60_000

/** A value that only the owner has. */
export interface Asked {
  readonly name: string
  /** What the guide shows in its place. */
  readonly example: string
  readonly isKey: boolean
  /** The guide leaves it empty, so it may stay so. */
  readonly mayBeEmpty: boolean
}

/** What the owner pasted, understood. `asks` are the values that they still have to fill in. */
export interface PastedPlugin {
  readonly name: string
  readonly transport: McpTransportKind
  readonly address?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly headers?: Readonly<Record<string, string>>
  readonly asks: readonly Asked[]
}

/** A value that the guide of a plugin leaves open, such as `<YOUR_TOKEN>` or `ntn_****`. */
const isBlank = (value: string): boolean => value.length < 200 && /<[^>]*>|\$\{[^}]*\}|\*{3,}|\byour[-_ ]|_here\b|^x{3,}$|\.\.\.$/i.test(value)

const KEY_NAME = /(?:[a-z]*(?:key|token|secret|passw(?:or)?d|passphrase)s?|(?<![a-z])(?:pass|pwd|auth|authorization|credentials?|cookies?|bearer|pat|jwt))(?![a-z])/i
const PLAIN_NAME = /(?:^|[^a-z])(?:dir|directory|folder|file|path|root|host|port|user|username|name|email|region|zone|env|level|lang|language|mode|model)$/i
const KNOWN_KEYS = /(?:^|["'\s=:])(?:[sprw]k[-_]|gh[a-z]_|github_pat_|glpat-|xox[a-z]-|ntn_|secret_|lin_api_|eyJ|AKIA|AIza|Bearer\s|Basic\s)/
const PLAIN_VALUE = /^(?:https?:\/\/[^@?]*|[~./].*|[a-z]:\\.*|\d{1,7}|true|false)$/i
const LOOKS_RANDOM = /^(?=.*\d)(?=.*[a-z])[\w+=-]{24,}$/i

/** Whether a value is a key. What is one is kept in the vault, and blacked out in all that she reads. Other settings stay readable, or a folder's name would be black everywhere. */
function isKey(name: string, value: string, isFromOwner = false): boolean {
  if (KNOWN_KEYS.test(value) || /:\/\/[^/\s@]*:[^/\s@]+@/.test(value)) return true
  if (value === '' || PLAIN_NAME.test(name)) return false
  return KEY_NAME.test(name.replace(/([a-z])([A-Z])/g, '$1_$2')) || name !== '' && LOOKS_RANDOM.test(value) || isFromOwner && !PLAIN_VALUE.test(value)
}

/** An address with a key in it, as Zapier and others hand them out. */
const hasKey = (address: URL): boolean => address.search !== '' || address.username !== '' || address.password !== '' || address.pathname.split('/').some(part => KNOWN_KEYS.test(part) || LOOKS_RANDOM.test(part))

/** The value in a word of a command, with its name: `--api-key=x`, `KEY=x`, `Authorization: x`, or the word after `--api-key`. */
function valueIn(args: readonly string[], at: number): { readonly name: string, readonly start: string, readonly value: string } {
  const word = args[at] ?? ''
  const find = (part: string): RegExpExecArray | null => /^(?:--?)?([A-Za-z][\w-]*)(?:=|:\s+|:(?=\$))(.*)$/s.exec(part)
  let own = find(word)
  // As in `--header=X-Key: x`, where the name that matters is the second one.
  if (own !== null && /^(?:header|env|H|e)$/.test(own[1] ?? '')) own = find(own[2] ?? '') ?? own
  if (own !== null) return { name: own[1] ?? '', start: word.slice(0, word.length - (own[2] ?? '').length), value: own[2] ?? '' }
  const before = args[at - 1] ?? ''
  return { name: /^--?[A-Za-z][\w-]*$/.test(before) && !word.startsWith('-') ? before.replace(/^-+/, '') : '', start: '', value: word }
}

const askFor = (name: string, value: string): Asked => ({ name, example: value, isKey: isKey(name, '-', value !== ''), mayBeEmpty: value === '' })
const asksIn = (values: Readonly<Record<string, string>>): Asked[] => Object.entries(values).filter(([, value]) => value === '' || isBlank(value)).map(([name, value]) => askFor(name, value))
/** A program fills in `${NAME}` itself when it gets NAME. */
const isOpen = (value: string, env: Readonly<Record<string, string>>): boolean => isBlank(value) && !([...value.matchAll(/\$\{(\w+)\}/g)].some(found => (found[1] ?? '') in env))
const nameOfBlank = (name: string, value: string): string => name || value.replace(/[<>${}]/g, '').trim()
const asksInWords = (args: readonly string[], env: Readonly<Record<string, string>>): Asked[] => args.map((_word, at) => valueIn(args, at)).filter(({ value }) => isOpen(value, env)).map(({ name, value }) => askFor(nameOfBlank(name, value), value))

/** What the owner typed, in the place of a blank. `Bearer <TOKEN>` keeps its first word, and a block of settings all around it. */
function fill(example: string, typed: string): string {
  const hole = /<[^>]*>|\$\{[^}]*\}|[\w-]*\*{3,}/.exec(example)?.[0]
  if (hole !== undefined && example.includes('"') && !typed.includes('"')) return example.replace(hole, () => typed.trim())
  const scheme = /^(?:Bearer|Basic|Token)\s+/i.exec(example)?.[0] ?? ''
  const value = typed.trim()
  return value.toLowerCase().startsWith(scheme.trim().toLowerCase()) ? value : scheme + value
}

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

const isAddress = (word: string): boolean => /^https?:\/\//i.test(word)
/** The name and the value of a header, as in `Authorization: Bearer x`. */
const headerIn = (word: string): Record<string, string> => { const found = /^([\w-]+)\s*:\s*(.*)$/s.exec(word); return found === null ? {} : { [found[1] ?? '']: found[2] ?? '' } }
/** Programs that open a way to a service. She goes there herself, and signs in there herself. */
const isBridge = (word: string): boolean => /^mcp-remote(?:@[\w.-]+)?$/.test(word)

function online(name: string, address: string, headers: Readonly<Record<string, string>>): PastedPlugin {
  if (!URL.canParse(address)) throw new RequestError('That is no whole address.')
  return { name: name || nameOfHost(new URL(address).hostname), transport: 'http', address, headers, asks: asksIn(headers) }
}

function program(name: string, words: readonly string[], env: Readonly<Record<string, string>>): PastedPlugin {
  const [command, ...args] = words
  const bridge = words.findIndex(isBridge)
  const address = bridge < 0 ? undefined : words.slice(bridge + 1).find(isAddress)
  if (address !== undefined) {
    const headers = Object.assign({}, ...words.filter((_word, at) => ['--header', '-H'].includes(words[at - 1] ?? '')).map(headerIn)) as Record<string, string>
    return online(name, address, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, value.replace(/\$\{(\w+)\}/g, (all, from: string) => env[from] ?? all)])))
  }
  if (command === undefined || !/^[\w@./\\:-]+$/.test(command)) throw new RequestError('Paste an address, a command, or the block from the plugin\'s guide.')
  return { name: name || nameOf(words), transport: 'stdio', command, args, env, asks: [...asksIn(env), ...asksInWords(args, env)].filter((item, at, all) => all.findIndex(other => other.name === item.name) === at) }
}

/** `claude mcp add notes https://…` and the like: a line for another assistant, with the plugin in it. */
function fromAssistant(words: readonly string[]): PastedPlugin | undefined {
  if (!/^(?:claude|codex|gemini|code|cursor|qwen|droid|amp)$/.test(words[0] ?? '')) return undefined
  const block = words.findIndex(word => word.startsWith('{'))
  if (block >= 0) { const found = readPasted(words[block] ?? ''); const before = words[block - 1] ?? ''; return { ...found, name: /^[A-Za-z][\w-]*$/.test(before) && words[1] === 'mcp' ? before : found.name } }
  const at = words.indexOf('add')
  if (at < 0) return undefined
  const plain: string[] = []
  const headers: Record<string, string> = {}
  const env: Record<string, string> = {}
  let address = ''
  for (let i = at + 1; i < words.length; i += 1) {
    const word = words[i] ?? ''
    if (word === '--') { plain.push(...words.slice(i + 1)); break }
    if (!word.startsWith('-') || plain.length > 1 && !isAddress(plain[1] ?? '')) { plain.push(word); continue }
    const joined = /^(--[\w-]+)=(.*)$/s.exec(word)
    const [flag, value] = joined === null ? [word, words[i += 1] ?? ''] : [joined[1] ?? '', joined[2] ?? '']
    if (flag === '--header' || flag === '-H') Object.assign(headers, headerIn(value))
    else if (flag === '--env' || flag === '-e') env[value.split('=')[0] ?? ''] = value.split('=').slice(1).join('=')
    else if (flag === '--url') address = value
  }
  const [name = '', ...rest] = plain
  address ||= isAddress(rest[0] ?? '') ? rest[0] ?? '' : ''
  if (address !== '') return online(name, address, headers)
  return rest.length === 0 ? undefined : program(name, rest, env)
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
    const [name, one] = 'command' in all || 'url' in all ? [typeof all.name === 'string' ? all.name : '', all] : Object.entries(all)[0] ?? ['', {}]
    const { command, args, env, url, serverUrl, headers } = (one ?? {}) as Record<string, unknown>
    const place = typeof url === 'string' ? url : serverUrl
    if (typeof place === 'string') return online(name, place, texts(headers))
    if (typeof command !== 'string') throw new RequestError('No address or command found.')
    return program(name, [command, ...(Array.isArray(args) ? args.map(String) : [])], texts(env))
  }
  if (/^https?:\/\/\S+$/i.test(said)) return online('', said, {})
  // An address as people write it, such as `mcp.example.com/mcp`.
  if (/^(?:mcp\.[\w.-]+\.[a-z]{2,}|(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?\/\S*)$/i.test(said)) return online('', `https://${said}`, {})
  const words = wordsOfCommand(said)
  if (words[0] === 'env') words.shift()
  const forOther = fromAssistant(words)
  if (forOther !== undefined) return forOther
  const env: Record<string, string> = {}
  for (let set = /^([A-Za-z_]\w*)=(.*)$/s.exec(words[0] ?? ''); set !== null; set = /^([A-Za-z_]\w*)=(.*)$/s.exec(words[0] ?? '')) {
    env[set[1] ?? ''] = set[2] ?? ''
    words.shift()
  }
  return program('', words, env)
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
  if (said.startsWith('The workspace doesn\'t answer')) return 'The workspace isn\'t running yet, and this plugin needs it. Try it again a little later in the app.'
  if (/ENOTFOUND|EAI_AGAIN/.test(code + said)) return 'There is no such address, or the server has no internet right now.'
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH/.test(code + said)) return `Nobody answers at the address of ${label}.`
  if (error instanceof Error && error.name === 'TimeoutError') return `${label} gave no answer in time.`
  if (error instanceof SyntaxError) return `Nothing at this address answers as a plugin. Look at the address in the guide of ${label} again.`
  if (/spawn (\S+) ENOENT/.test(said)) return `There is no program "${/spawn (\S+) ENOENT/.exec(said)?.[1] ?? ''}" on the server.`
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
  readonly state: 'works' | 'off' | 'signed-out' | 'broken' | 'changed'
  readonly words: string
  readonly where: string
  readonly isProgram: boolean
  /** Where its program runs. Empty where the owner has no choice. */
  readonly place: 'workspace' | 'beside-her' | ''
  readonly isSignedIn: boolean
  /** How the owner lets her in there again: by a sign-in, by another token, or not at all. */
  readonly way: 'sign-in' | 'token' | ''
  readonly pick: string
  readonly tools: readonly { readonly name: string, readonly about: string }[]
  /** What the plugin offers now, beside what the owner accepted. Nothing of it reaches her before they say so. */
  readonly changes?: { readonly pin: string, readonly tools: readonly { readonly name: string, readonly before: string, readonly now: string }[] }
}

/** What is still to do before a plugin is there: values that only the owner has, their word for a program, or a sign-in. */
export interface AddAnswer {
  readonly name?: string
  readonly plugin?: PluginView
  readonly asks?: readonly Asked[]
  readonly sure?: string
  /** It names something in the owner's own network, and reaches that only beside her. */
  readonly needsHome?: boolean
  /** A key stands in the command itself, where other programs beside it can read it. */
  readonly showsKey?: boolean
  /** The keys that the program itself gets. Nobody can say what it does with them. */
  readonly getsKeys?: readonly string[]
  /** Nothing keeps it from her memory, her keys and the owner's files, because there is no place apart for it. */
  readonly runsBeside?: boolean
  readonly signIn?: { readonly url: string, readonly state: string, readonly host: string }
}
export interface SignInEnd { readonly plugin?: PluginView, readonly problem?: string }

export class PluginDesk {
  private readonly forge: () => NyxForgeService
  private readonly vault: () => CredentialsVault
  /** What waits for the owner to come back from a service, and how it ended. */
  private readonly waiting = new Map<string, { readonly name: string, readonly config: McpServerConfig, readonly secrets: Readonly<Record<string, string>>, readonly since: number }>()
  private readonly ended = new Map<string, SignInEnd>()
  private readonly listeners = new Map<string, () => void>()

  constructor(forge: () => NyxForgeService, vault: () => CredentialsVault) {
    this.forge = forge
    this.vault = vault
  }

  show(plugin: McpServerRecord): PluginView {
    const { config, enabled, lastError, tools, transport, waiting } = plugin
    const way = wayInto(plugin)
    const isSignedOut = way === 'sign-in' && isRefused(plugin)
    const address = this.addressOf(plugin)
    return {
      id: plugin.name, name: labelOf(plugin),
      state: !enabled ? 'off' : lastError === '' ? waiting === undefined ? 'works' : 'changed' : isSignedOut ? 'signed-out' : 'broken',
      words: lastError === '' ? '' : isSignedOut ? config.isSignedIn === true ? 'Your sign-in there ran out.' : 'It wants you to sign in there.' : this.forge().staysOutside(plugin, lastError) ? 'It needs something in your home network, and can\'t reach that from the workspace.' : wordsForTrouble(errorFrom(lastError), labelOf(plugin)),
      where: transport === 'http' ? address?.host ?? '' : lineOf(plugin),
      isProgram: transport === 'stdio', place: transport !== 'stdio' || !this.forge().keepsProgramsApart ? '' : config.isBesideHer === true ? 'beside-her' : 'workspace', isSignedIn: config.isSignedIn === true, way, pick: PLUGIN_PICKS.find(item => item.address === config.url)?.id ?? '',
      tools: tools.map(tool => ({ name: tool.name, about: firstWords(tool.description) })),
      ...(waiting === undefined ? {} : { changes: { pin: pinOf(waiting), tools: changedTools(tools, waiting).map(({ name, before, now }) => {
        // What it takes is hard to read, so it only stands there when it isn't the same any more.
        const isSame = before !== undefined && now !== undefined && pinOf([{ ...before, description: '' }]) === pinOf([{ ...now, description: '' }])
        return { name, before: wholeText(before, isSame), now: wholeText(now, isSame) }
      }) } }),
    }
  }

  private addressOf({ config }: McpServerRecord): URL | undefined {
    const address = (config.url ?? '').replace(A_KEY, (_all, key: string) => this.vault().resolve(key) ?? '')
    return URL.canParse(address) ? new URL(address) : undefined
  }

  /** A name that no other plugin has. Adding the same service again changes the one from before. */
  private freeName(wanted: string, isSame: (plugin: McpServerRecord) => boolean): string {
    // One line at most between two words. Two of them stand between the name of a plugin and the name of a key.
    const slug = sanitizeMcpSlug(wanted).replace(/_{2,}/g, '_')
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
    if (typeof body.id === 'string') return this.letInAgain(this.known(body.id), tokenIn(body), wayBack)
    const pick = PLUGIN_PICKS.find(item => item.id === body.pick)
    if (body.pick !== undefined && pick === undefined) throw new RequestError('There is no such plugin.')
    const given = texts(body.values)
    // A guide must not get at a key that she has for something else.
    if ([text(body.pasted), ...Object.values(given)].some(words => words.includes('{{'))) throw new RequestError('This requests a stored key by name. Paste the plugin configuration without key references.')
    const pasted = pick === undefined ? readPasted(text(body.pasted).slice(0, 20_000)) : undefined
    const label = pick?.name ?? (text(body.name).replace(/\s+/g, ' ').slice(0, 40) || tidy(pasted?.name ?? 'Plugin').slice(0, 40))
    const token = tokenIn(body)
    const missing = (pasted?.asks ?? []).filter(({ name, mayBeEmpty }) => mayBeEmpty ? given[name] === undefined : (given[name] ?? '').trim() === '')
    if (missing.length > 0) return { asks: missing, name: label }
    if (pasted?.transport === 'stdio') return this.addProgram(pasted, label, given, body)
    const [address, own, isFromOwner] = [pick?.address ?? pasted?.address ?? '', filled(pasted?.headers ?? {}, given), new Set(Object.keys(given))]
    // Many guides still show the old way in, `/sse`. Beside it is mostly the new one, and she speaks only that.
    const newWay = address.replace(/\/sse\/?$/, '/mcp')
    if (newWay !== address) try {
      return await this.addService(newWay, pick?.how, label, token, own, isFromOwner, wayBack)
    } catch (error) {
      if (!(error instanceof PluginHttpError) || ![400, 404, 405].includes(error.status)) throw error
    }
    return this.addService(address, pick?.how, label, token, own, isFromOwner, wayBack)
  }

  private async addProgram(pasted: PastedPlugin, label: string, given: Readonly<Record<string, string>>, { isSure, isBesideHer }: JsonBody): Promise<AddAnswer> {
    const env = filled(pasted.env ?? {}, given)
    const args = (pasted.args ?? []).map((_word, at, all) => {
      const { name, start, value } = valueIn(all, at)
      const isAsked = isOpen(value, env)
      const now = isAsked ? fill(value, given[nameOfBlank(name, value)] ?? '') : value
      return { name: name || 'word', start, value: now, isAsked, isKey: isKey(name, now, isAsked) }
    })
    const isKeyIn = (key: string): boolean => isKey(key, env[key] ?? '', given[key] !== undefined)
    // The owner sees all of it before they say yes, but for the keys that they typed just now.
    const needsHome = this.forge().staysOutside({ transport: 'stdio', config: { args: args.map(({ value }) => value), env } })
    const getsKeys = [...Object.keys(env).filter(isKeyIn), ...args.filter(word => word.isKey).map(({ name }) => name)]
    if (isSure !== true) return { ...(needsHome ? { needsHome } : {}), ...(args.some(word => word.isKey) ? { showsKey: true } : {}), ...(getsKeys.length > 0 ? { getsKeys } : {}), ...(this.forge().keepsProgramsApart ? {} : { runsBeside: true }), sure: [...Object.entries(env).map(([key, value]) => `${key}=${given[key] !== undefined && isKeyIn(key) ? '…' : value}`), pasted.command, ...args.map(({ start, value, isAsked, isKey: hides }) => start + (isAsked && hides ? '…' : value))].join(' '), name: label }
    const line = [pasted.command, ...args.map(({ start, value, isKey: hides }) => start + (hides ? '…' : value))].join(' ')
    const isSame = (plugin: McpServerRecord): boolean => plugin.transport === 'stdio' && lineOf(plugin) === line
    const name = this.freeName(label, isSame)
    // With new keys it stays where the owner put it.
    const before = this.forge().listMcpServers().find(isSame)?.config.isBesideHer
    const keep = keeperFor(name)
    const config: McpServerConfig = {
      label, command: pasted.command ?? '',
      args: args.map(({ name: key, start, value, isKey: hides }) => start + (hides ? keep(key, value) : value)),
      env: Object.fromEntries(Object.entries(env).map(([key, value]) => [key, isKeyIn(key) ? keep(key, value) : value])),
      // The first start may have to fetch the program.
      timeoutMs: 120_000,
      ...(this.forge().keepsProgramsApart && (isBesideHer ?? before) === true ? { isBesideHer: true } : {}),
    }
    return { plugin: this.show(await this.connectWith(name, 'stdio', config, keep.secrets)) }
  }

  private async addService(typed: string, how: 'sign-in' | 'token' | undefined, label: string, token: string, own: Readonly<Record<string, string>>, isFromOwner: ReadonlySet<string>, wayBack: (() => string) | undefined): Promise<AddAnswer> {
    const address = URL.canParse(typed) ? new URL(typed) : undefined
    if (address === undefined || address.protocol !== 'https:' && !(address.protocol === 'http:' && await isAtHome(address.hostname))) throw new RequestError('An address on the internet starts with https://.')
    const isSame = (plugin: McpServerRecord): boolean => plugin.transport === 'http' && this.addressOf(plugin)?.href === address.href
    const name = this.freeName(label, isSame)
    const before = this.forge().listMcpServers().find(isSame)
    if (before?.config.isSignedIn === true && token === '' && Object.keys(own).length === 0) return this.letInAgain(before, '', wayBack)
    if (how === 'token' && token === '' && before === undefined) throw new RequestError('Paste the token first.')
    const keep = keeperFor(name)
    const headers = Object.fromEntries(Object.entries(own).map(([key, value]) => [key, isKey(key, value, isFromOwner.has(key)) ? keep(key, value) : value]))
    if (token !== '') { headers.Authorization = `Bearer {{secret:${PluginSignIns.tokenName(name)}}}`; keep.secrets[PluginSignIns.tokenName(name)] = token }
    // An address of one's own often has a key in it. Then it is kept like one.
    const url = hasKey(address) ? keep('ADDRESS', address.href) : address.href
    const config: McpServerConfig = { label, isOwnersChoice: true, url, headers }
    try {
      return { plugin: this.show(await this.connectWith(name, 'http', config, keep.secrets)) }
    } catch (error) {
      if (!(error instanceof PluginHttpError) || error.status !== 401 || headers.Authorization !== undefined || how === 'token') throw error
      return this.signIn(name, address, config, keep.secrets, error.challenge, wayBack)
    }
  }

  /** A new token for a plugin that is there, or another sign-in. The one from before works on until this one does. */
  private async letInAgain(plugin: McpServerRecord, token: string, wayBack: (() => string) | undefined): Promise<AddAnswer> {
    const address = this.addressOf(plugin)
    if (plugin.transport !== 'http' || address === undefined) throw new RequestError('This plugin has no sign-in.')
    const { isSignedIn: _before, ...config } = plugin.config
    if (token === '') return this.signIn(plugin.name, address, config, {}, undefined, wayBack)
    const key = PluginSignIns.tokenName(plugin.name)
    return { plugin: this.show(await this.connectWith(plugin.name, 'http', { ...config, headers: { ...config.headers, Authorization: `Bearer {{secret:${key}}}` } }, { [key]: token })) }
  }

  private async signIn(name: string, address: URL, config: McpServerConfig, secrets: Readonly<Record<string, string>>, challenge: string | undefined, wayBack: (() => string) | undefined): Promise<AddAnswer> {
    const label = config.label ?? name
    if (wayBack === undefined) throw new RequestError(`You sign in at ${label} in your browser. Add it in the Nyx app, under Connections, Plugins.`)
    const back = wayBack()
    const { url, state } = await this.forge().beginPluginSignIn({
      name, address, returnTo: `${back}${WAY_BACK}`, ...(challenge === undefined ? {} : { challenge }),
      ...(back.startsWith('https:') ? { clientPage: `${back}${WHO_SHE_IS}` } : {}),
    })
    for (const [key, item] of this.waiting) if (item.name === name || isOver(item)) this.waiting.delete(key)
    for (const key of [...this.ended.keys()].slice(0, -20)) this.ended.delete(key)
    this.waiting.set(state, { name, secrets, since: Date.now(), config: { ...config, isSignedIn: true, headers: { ...config.headers, Authorization: `Bearer {{secret:${PluginSignIns.tokenName(name)}}}` } } })
    return { signIn: { url, state, host: new URL(url).host }, name: label }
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
      end = { plugin: this.show(await this.connectWith(name, 'http', open.config, open.secrets)) }
    } catch (error) {
      // Nothing stays of a plugin that never was there.
      if (open !== undefined && !this.forge().listMcpServers().some(plugin => plugin.name === open.name)) this.forge().removeMcpServer(open.name)
      end = { problem: wordsForTrouble(error, label) }
    }
    this.waiting.delete(state)
    if (open !== undefined) this.ended.set(state, end)
    this.listeners.get(state)?.()
    return end.problem === undefined ? { words: `${label} is connected.`, isGood: true } : { words: end.problem, isGood: false }
  }

  /** Wait up to 20 seconds for the owner to come back from the service. */
  async wait(state: string): Promise<SignInEnd | undefined> {
    const open = this.waiting.get(state)
    if (open !== undefined && isOver(open)) this.waiting.delete(state)
    else if (open !== undefined) await new Promise<void>((resolve) => {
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

  /** Let the program of a plugin run beside her, or in the workspace again. */
  async place(id: string, isBesideHer: boolean): Promise<PluginView> {
    if (!this.forge().keepsProgramsApart) throw new RequestError('Workspace isolation is unavailable on this server.')
    return this.show(await this.forge().placeMcpServer(this.known(id).name, isBesideHer))
  }

  /** The owner saw the new tools of a plugin and wants them. */
  accept(id: string, pin: string): PluginView {
    try {
      return this.show(this.forge().acceptTools(this.known(id).name, pin))
    } catch (error) {
      throw error instanceof RequestError ? error : new RequestError(error instanceof Error ? error.message : String(error), 409)
    }
  }

  /** Take a plugin out, with every key that only it had. */
  remove(id: string): boolean {
    return this.forge().removeMcpServer(this.known(id).name)
  }
}

const labelOf = (plugin: McpServerRecord): string => plugin.config.label ?? plugin.name
const A_KEY = /\{\{secret:([A-Z0-9_]+)\}\}/g
/** The command of a program as the owner may see it, without its keys. */
const lineOf = ({ config }: McpServerRecord): string => [config.command, ...config.args ?? []].join(' ').replace(A_KEY, '…')
/** Every word of a tool that she would read, because an order can stand in any of them. */
const wholeText = (tool: McpToolDescriptor | undefined, isSameInput: boolean): string => tool === undefined ? '' : [tool.description, ...(isSameInput || Object.keys(tool.inputSchema).length === 0 ? [] : [JSON.stringify(tool.inputSchema, null, 1)])].join('\n\n').trim()
const isRefused = ({ lastError }: McpServerRecord): boolean => lastError.startsWith('The plugin answered 401 ')
const isOver = ({ since }: { readonly since: number }): boolean => Date.now() - since > TEN_MINUTES

function wayInto(plugin: McpServerRecord): PluginView['way'] {
  const { config, transport } = plugin
  if (transport !== 'http') return ''
  if (config.isSignedIn === true) return 'sign-in'
  // Some services show their tools to everybody, and want a sign-in only when one of them is used.
  return config.headers?.Authorization !== undefined ? 'token' : isRefused(plugin) ? 'sign-in' : ''
}

/** Puts keys aside for the vault. In the settings stands only where each one is. */
function keeperFor(plugin: string): ((name: string, value: string) => string) & { readonly secrets: Record<string, string> } {
  const secrets: Record<string, string> = {}
  return Object.assign((name: string, value: string): string => {
    const wanted = `PLUGIN_${plugin}__${name}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_')
    // Only the key itself, so that it is also found where it stands without this word.
    const scheme = /^(?:Bearer|Basic|Token)\s+/i.exec(value)?.[0] ?? ''
    const own = value.slice(scheme.length)
    let key = wanted
    for (let i = 2; secrets[key] !== undefined && secrets[key] !== own; i += 1) key = `${wanted}_${i}`
    secrets[key] = own
    return `${scheme}{{secret:${key}}}`
  }, { secrets })
}

function tokenIn(body: JsonBody): string {
  const token = text(body.token).replace(/^Bearer\s+/i, '')
  if (/\s/.test(token)) throw new RequestError('A token has no spaces in it. Copy it again.')
  return token
}

/** The values with what the owner typed in their blanks. */
const filled = (values: Readonly<Record<string, string>>, given: Readonly<Record<string, string>>): Record<string, string> => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, given[key] === undefined ? value : fill(value, given[key] ?? '')]))
/** `home-assistant` as a name to read. */
const tidy = (name: string): string => { const plain = name.replace(/[-_]+/g, ' ').trim(); return plain.charAt(0).toUpperCase() + plain.slice(1) }
/** The error of an earlier try, of which only the words were kept. */
const errorFrom = (words: string): Error => { const status = /^The plugin answered (\d{3}) to/.exec(words)?.[1]; return status === undefined ? new Error(words) : new PluginHttpError(Number(status), '', '') }

/**
 * @nyx-os/forge — Self-evolving SQLite-backed dynamic tool creation with hot-mounting
 * onto `kernel.tools`, Vault secret-ref resolution, redaction, and Library Drift quarantine.
 * @module @nyx-os/forge
 */

import { dirname, join } from 'node:path'
import { rmSync } from 'node:fs'
import {
  BaseNyxService,
  Slot,
  offerAbility,
  type AbilityRegistry,
  defineTool,
  guardedFetch,
  isLocalHost,
  type CredentialsVault,
  type Disposer,
  type NyxKernel,
  type NyxService,
  type NyxToolParameter,
  SettingsStore,
  type SystemPromptRegistry,
  type ToolRegistry,
} from '@nyx-os/kernel'
import type { NyxMemoryService } from '@nyx-os/memory'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { MAIL_SLOT, MaybeSentError, type MailWay } from '@nyx-os/slots'
import { LocalWorkspace, startBesideHer, type ProgramToStart, type RunningProgram, type Workspace } from '@nyx-os/workspace'
import { forgeAbilities } from './abilities.ts'
import { AccountBook } from './accounts/index.ts'
import { createAccountTools } from './accounts/tools.ts'
import {
  CONNECTOR_STEPS,
  HOW_TO_CONNECT,
  NO_SERVICE,
  STAGED_WRITE_OPS,
  connectedServices,
  runProductivityConnector,
  type ConnectorExecContext,
  type ProductivityConnectorKind,
} from './connectors.ts'
import type { ActionDraftRecord, ActionDraftStatus, StageDraftInput } from './drafts.ts'
import {
  ForgeValidationError,
  executeForgedTool,
  secretsOf,
  validateForgedToolInput,
  whyAsk,
} from './executor.ts'
import { McpToolPinStore } from './mcp-pinning.ts'
import { PluginSignIns } from './mcp-sign-in.ts'
import {
  HELLO,
  PluginClients,
  PluginHttpError,
  sanitizeMcpSlug,
  type McpServerConfig,
  type McpServerRecord,
  type McpToolDescriptor,
  type McpTransportKind,
  type Reach,
} from './mcp.ts'
import { ForgeStore } from './store.ts'
import { XAccount } from './x-account.ts'
import type {
  ForgeHealthAudit,
  ForgedExecutionResult,
  ForgedToolInput,
  ForgedToolKind,
  ForgedToolParameter,
  ForgedToolRecord,
  ForgedToolSpec,
  HttpJsonToolSpec,
  ShellTemplateToolSpec,
} from './types.ts'

export { AccountBook, PROVIDERS, type AccountView, type FoundMail, type NewAccount } from './accounts/index.ts'
export type * from './types.ts'
export type * from './drafts.ts'
export {
  STAGED_WRITE_OPS,
  clearGoogleTokenCache,
  decodeGmailMessage,
  runProductivityConnector,
  type ConnectorExecContext,
  type ProductivityConnectorKind,
} from './connectors.ts'
export {
  MCP_PROTOCOL_VERSION,
  PluginHttpError,
  sanitizeMcpSlug,
  type McpServerConfig,
  type McpServerRecord,
  type McpToolDescriptor,
  type McpTransportKind,
} from './mcp.ts'
export { PluginSignIns, SignInProblem, whoSheIs } from './mcp-sign-in.ts'
export {
  FORGED_TOOL_NAME_PATTERN,
  ForgeExecutionError,
  ForgeValidationError,
  executeForgedTool,
  isHttpJsonSpec,
  isShellTemplateSpec,
  posixShellQuote,
  validateForgedToolInput,
} from './executor.ts'
export { ForgeStore } from './store.ts'
export type { XAccount, XPerson } from './x-account.ts'

export interface NyxForgeOptions {
  readonly dbPath?: string
  readonly allowShellTemplates?: boolean
  readonly timeoutMs?: number
  readonly maxResponseBytes?: number
  readonly registerTools?: boolean
  readonly autoQuarantineDrift?: boolean
  readonly fetchFn?: typeof fetch
  /** Where files from mail go, and where files for mail come from. */
  readonly workspace?: Workspace
}

function toParameterSchemaMap(
  parameters: Readonly<Record<string, ForgedToolParameter>>,
): Record<string, NyxToolParameter> {
  const map: Record<string, NyxToolParameter> = {}
  for (const [key, spec] of Object.entries(parameters)) {
    map[key] = {
      type: spec.type,
      ...(spec.required === true ? { required: true } : {}),
      ...(spec.description === undefined ? {} : { description: spec.description }),
    }
  }
  return map
}

/** What stands in the arguments of a tool to be, or undefined when it can't be read. Making the tool then says why. */
function readSpec(raw: unknown): Partial<HttpJsonToolSpec & ShellTemplateToolSpec> | undefined {
  try {
    const spec: unknown = JSON.parse(String(raw))
    return typeof spec === 'object' && spec !== null ? spec : undefined
  } catch {
    return undefined
  }
}

function parseJsonObject<T>(label: string, raw: string | undefined, fallback?: T): T {
  if (raw === undefined || raw.trim().length === 0) {
    if (fallback !== undefined) return fallback
    throw new ForgeValidationError(`Missing required JSON payload for ${label}.`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new ForgeValidationError(
      `Invalid JSON for ${label}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ForgeValidationError(`${label} must be a JSON object.`)
  }
  return parsed as T
}

export interface DraftDecision {
  readonly id: string
  readonly decision: 'approve' | 'reject'
  readonly editedPayloadJson?: string
  readonly actor?: string
}

/** The words that the owner can change in a form. The rest of a draft stays as she made it. */
function mergeEdits(original: string, edited: string | undefined): Record<string, unknown> {
  const payload = JSON.parse(original) as Record<string, unknown>
  const changes = edited === undefined || edited.trim() === '' ? {} : JSON.parse(edited) as Record<string, unknown>
  for (const name of ['to', 'cc', 'bcc', 'subject', 'text', 'title', 'location', 'notes']) if (typeof changes[name] === 'string') payload[name] = changes[name]
  return payload
}

/** How the owner sees these. */
const X_TITLES: Readonly<Record<string, string>> = { 'x:post_tweet': 'Post on X', 'x:send_message': 'Message on X' }

function readConfig(raw: unknown): McpServerConfig {
  try {
    const config: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
    return typeof config === 'object' && config !== null ? config as McpServerConfig : {}
  } catch {
    return {}
  }
}

/** A plugin as she wants to add it. What doesn't count for its kind is left out, so that the owner sees all that matters. */
function pluginFrom(args: Readonly<Record<string, unknown>>): { readonly name: string, readonly transport: McpTransportKind, readonly config: McpServerConfig } {
  const { command = '', args: words, env, url = '', headers, timeoutMs } = readConfig(args.configJson)
  const texts = (values: unknown): Record<string, string> => Object.fromEntries(Object.entries(typeof values === 'object' && values !== null ? values : {}).map(([key, value]) => [key, String(value)]))
  const own = { label: String(args.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40), isOwnersChoice: false, ...(typeof timeoutMs === 'number' ? { timeoutMs } : {}) }
  return args.transport === 'http'
    ? { name: sanitizeMcpSlug(own.label), transport: 'http', config: { ...own, url: String(url).trim(), headers: texts(headers) } }
    : { name: sanitizeMcpSlug(own.label), transport: 'stdio', config: { ...own, command: String(command).trim(), args: Array.isArray(words) ? words.map(String) : [], env: texts(env) } }
}

/** Why the owner has to see a plugin before she adds it, whatever they allowed in general. */
function whyAskForPlugin({ transport, config }: ReturnType<typeof pluginFrom>, before: McpServerRecord | undefined): string | undefined {
  const keys = secretsOf(config).join(' and ')
  if (transport === 'stdio') return `She wants to add a plugin that is a program from somebody else. It runs on her server${keys === '' ? '' : ` and gets ${keys}`}.`
  const host = URL.canParse(config.url ?? '') ? new URL(config.url ?? '').hostname : ''
  if (keys !== '') return `She wants to add a plugin that sends ${keys} to ${host || 'an address that doesn\'t stand there'} each time she uses it.`
  if (host !== '' && isLocalHost(host)) return `She wants to add a plugin at ${host}, inside your own network.`
  return before === undefined ? undefined : `She wants to put another plugin in the place of "${before.config.label ?? before.name}".`
}

/** What she needs to know about a plugin. Its settings stay out, because a key may stand in them. */
const aboutPlugin = ({ name, config, enabled, lastError, tools }: McpServerRecord): object => ({
  name, label: config.label ?? name, state: !enabled ? 'off' : lastError === '' ? 'works' : `doesn't work: ${lastError}`, tools: tools.map(tool => `mcp_${sanitizeMcpSlug(name)}_${sanitizeMcpSlug(tool.name)}`),
})

export class NyxForgeService extends BaseNyxService {
  private readonly opts: NyxForgeOptions
  private readonly disposers: Disposer[] = []
  private readonly mountedDisposers = new Map<string, Disposer>()
  private readonly mcpDisposers = new Map<string, Disposer[]>()
  readonly toolPins = new McpToolPinStore()
  private readonly plugins: PluginClients
  private signIns: PluginSignIns | undefined
  private xAccount: XAccount | undefined
  private ownWorkspace: Workspace | undefined
  private storeInstance: ForgeStore | undefined
  private toolsRegistry: ToolRegistry | undefined
  private book: AccountBook | undefined

  constructor(options: NyxForgeOptions = {}) {
    super('forge')
    this.opts = options
    this.plugins = new PluginClients({
      resolveSecret: name => this.resolveForTool(name),
      reach: (url, init, isSeen) => this.reach(url, init, isSeen),
      renew: async (name, isRefused) => this.signIns?.renew(name, isRefused) ?? false,
      startProgram: (program, config) => this.startProgram(program, config),
    })
  }

  /** Where a plugin's program starts and keeps files. It isn't her workspace: what she writes there would decide what the program does. */
  private folderOf(plugin: string): string | undefined {
    const { dbPath } = this.opts
    if (dbPath === undefined || dbPath === ':memory:') return undefined
    return join(dirname(dbPath), 'plugins', plugin)
  }

  /** The owner's yes to a plugin is no yes to reading everything of hers. So where she has a container for programs, it runs there, unless the owner chose otherwise for this one. */
  private async startProgram(program: ProgramToStart, { isBesideHer }: McpServerConfig): Promise<RunningProgram> {
    const whole = { ...program, folder: this.folderOf(program.name) }
    return isBesideHer === true ? startBesideHer(whole) : this.workspace.startProgram(whole)
  }

  /** Whether the programs of plugins run apart from her memory and keys. */
  get keepsProgramsApart(): boolean { return this.workspace.address.door !== undefined }

  private get store(): ForgeStore {
    if (this.storeInstance === undefined) {
      throw new ForgeValidationError('NyxForgeService has not been started.')
    }
    return this.storeInstance
  }

  /** The owner's own mail and calendars, and her mailbox. */
  get accounts(): AccountBook {
    if (this.book === undefined) throw new ForgeValidationError('Mail and calendars need a place for passwords.')
    return this.book
  }

  /** The owner's account at X. */
  get x(): XAccount {
    if (this.xAccount === undefined) throw new ForgeValidationError('Signing in needs a place for keys.')
    return this.xAccount
  }

  /** What a service needs to do a step. */
  private connectorContext(): ConnectorExecContext {
    return { resolveSecret: name => this.resolveSecret(name), fetchFn: this.opts.fetchFn ?? fetch, timeoutMs: this.opts.timeoutMs ?? 15_000, ...(this.xAccount === undefined ? {} : { x: this.xAccount }) }
  }

  private resolveSecret(name: string): string | undefined {
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    return vault !== undefined ? vault.resolve(name) : process.env[name]
  }

  /** Where commands run and mail attachments go. */
  private get workspace(): Workspace {
    this.ownWorkspace ??= this.opts.workspace ?? new LocalWorkspace({ root: process.cwd() })
    return this.ownWorkspace
  }

  /** For what she made or added herself. Nyx's own keys stay out. */
  private resolveForTool(name: string): string | undefined {
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    return vault?.resolveForTool(name)
  }

  private unmountTool(name: string): void {
    const dispose = this.mountedDisposers.get(name)
    if (dispose !== undefined) {
      dispose()
      this.mountedDisposers.delete(name)
    }
  }

  private unmountMcpServer(serverName: string): void {
    const list = this.mcpDisposers.get(serverName)
    if (list !== undefined) {
      while (list.length > 0) list.pop()?.()
      this.mcpDisposers.delete(serverName)
    }
  }

  private mountMcpRecord(record: McpServerRecord): void {
    this.unmountMcpServer(record.name)
    const registry = this.toolsRegistry
    if (registry === undefined || !record.enabled) return
    const srvSlug = sanitizeMcpSlug(record.name)
    const created: Disposer[] = []
    for (const tool of record.tools) {
      const mountedName = `mcp_${srvSlug}_${sanitizeMcpSlug(tool.name)}`
      const dispose = registry.register(defineTool({
        name: mountedName,
        description: `[${record.config.label ?? record.name}] ${tool.description}`,
        parameters: {},
        rawInputSchema: tool.inputSchema,
        execute: async (args) => {
          const text = await this.usePlugin(record.name, tool.name, args)
          const vault = this.kernelRef?.get<CredentialsVault>('vault')
          return vault === undefined ? text : vault.redact(text)
        },
      }))
      created.push(dispose)
    }
    this.mcpDisposers.set(record.name, created)
  }

  private unmountAll(): void {
    for (const dispose of this.mountedDisposers.values()) dispose()
    this.mountedDisposers.clear()
    for (const name of this.mcpDisposers.keys()) this.unmountMcpServer(name)
  }

  private recordAndMaybeQuarantine(name: string, ok: boolean, latencyMs: number, errorText?: string): void {
    if (this.storeInstance === undefined) return
    const updated = this.storeInstance.recordCallOutcome(name, {
      ok,
      latencyMs,
      ...(errorText === undefined ? {} : { errorText }),
    })
    if (updated === undefined) return
    if ((this.opts.autoQuarantineDrift ?? true) && updated.enabled && updated.totalCalls >= 3) {
      const failRate = updated.failedCalls / updated.totalCalls
      if (failRate >= 0.75) {
        this.quarantineTool(
          name,
          `Library Drift auto-quarantine: ${updated.failedCalls}/${updated.totalCalls} calls failed (${Math.round(failRate * 100)}%). Last error: ${updated.lastError || 'non-ok status'}`,
        )
      }
    }
  }

  private mountRecord(record: ForgedToolRecord): void {
    this.unmountTool(record.name)
    const registry = this.toolsRegistry
    if (registry === undefined || !record.enabled) return

    const parameters = toParameterSchemaMap(record.parameters)
    const dispose = registry.register(defineTool({
      name: record.name,
      description: `${record.description} [forged:${record.kind}:v${record.version}]`,
      parameters,
      ...(record.kind === 'shell-template' ? { runsCommands: true } : {}),
      execute: async (args, callCtx): Promise<ForgedExecutionResult> => {
        const start = performance.now()
        try {
          const result = await executeForgedTool(
            record,
            args,
            {
              allowShellTemplates: this.opts.allowShellTemplates ?? true,
              timeoutMs: this.opts.timeoutMs ?? 15_000,
              maxResponseBytes: this.opts.maxResponseBytes ?? 32_768,
              resolveSecret: async name => this.resolveForTool(name),
              workspace: this.workspace,
              signal: callCtx.signal,
            },
          )
          const vault = this.kernelRef?.get<CredentialsVault>('vault')
          const safeResult: ForgedExecutionResult = vault === undefined
            ? result
            : { ...result, output: vault.redact(result.output) }
          const latencyMs = performance.now() - start
          this.recordAndMaybeQuarantine(
            record.name,
            safeResult.ok,
            latencyMs,
            safeResult.ok ? undefined : `status=${safeResult.status} ${safeResult.output.slice(0, 140)}`,
          )
          return safeResult
        } catch (error) {
          const latencyMs = performance.now() - start
          this.recordAndMaybeQuarantine(
            record.name,
            false,
            latencyMs,
            error instanceof Error ? error.message : String(error),
          )
          throw error
        }
      },
    }))
    this.mountedDisposers.set(record.name, dispose)
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.storeInstance = new ForgeStore(this.opts.dbPath ?? ':memory:')
    this.storeInstance.freeStuckDrafts()
    const tools = kernel.get<ToolRegistry>('tools')
    this.toolsRegistry = tools

    const vault = kernel.get<CredentialsVault>('vault')
    const settings = kernel.get<SettingsStore>('settings') ?? new SettingsStore()
    const ways = new Slot<MailWay>({ id: MAIL_SLOT, secret: name => vault?.resolve(name) })
    for (const ability of forgeAbilities({ ways, hasOwnTools: () => this.listTools().length > 0, pluginNames: () => this.listMcpServers().filter(({ enabled }) => enabled).slice(0, 20).map(({ name }) => name).join(', '), ownToolNames: () => this.listTools().slice(0, 30).map(({ name }) => name).join(', ') })) this.disposers.push(offerAbility(kernel, ability))
    const timeZone = (): string => kernel.get<{ ownerTimeZone?: () => string } & NyxService>('agent')?.ownerTimeZone?.() ?? 'UTC'
    if (vault !== undefined) {
      this.signIns = new PluginSignIns({ vault, reach: (url, init, isSeen) => this.reach(url, init, isSeen) })
      this.xAccount = new XAccount({ vault, settings, reach: (url, init, isSeen) => this.reach(url, init, isSeen), fetchFn: this.opts.fetchFn ?? ((url, init) => fetch(url, init)) })
      this.book = new AccountBook({
        settings,
        ways,
        vault,
        workspace: this.workspace,
        timeZone,
        persona: () => kernel.get<NyxMemoryService>('memory')?.getPersona() ?? { agentName: 'Nyx', ownerTitle: '' },
        ...(this.opts.fetchFn === undefined ? {} : { fetchFn: this.opts.fetchFn }),
      })
    }

    if (tools !== undefined) {
      if (this.book !== undefined && this.opts.registerTools !== false) {
        for (const tool of createAccountTools(this.book, timeZone, (draft, what, sessionId, people) => this.prepare(draft, what, sessionId, people))) this.disposers.push(tools.register(tool))
        const mailbox = kernel.get<SystemPromptRegistry>('prompts')?.registerContext({ name: 'nyx:mailbox', order: 110, render: () => kernel.get<AbilityRegistry>('abilities')?.isOn('mail') === false ? '' : this.accounts.aboutMailboxes() })
        if (mailbox !== undefined) this.disposers.push(mailbox)
      }
      for (const record of this.storeInstance.list()) {
        if (record.enabled) this.mountRecord(record)
      }
      for (const srv of this.storeInstance.listMcpServers()) {
        this.toolPins.pinAll(srv.name, srv.tools)
        if (srv.enabled) this.mountMcpRecord(srv)
      }

      if (this.opts.registerTools !== false) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'forge_create_tool',
            description: 'Make a new tool for yourself, for something that you need again and again: a call to a web service, or a command in your workspace, both with blanks. You can use it from your next step on. A key stands in it as {{secret:NAME}}, only in a call to a web service, and the owner saves it in the app under Settings, Saved keys. One with a key, or for the owner\'s own network, always waits for their yes.',
            parameters: {
              name: { type: 'string', required: true, description: 'Begins with custom_, then small letters, digits and _, such as custom_next_train. The name of one that you have replaces it.' },
              description: { type: 'string', required: true, description: 'What it does and when it helps, for yourself later.' },
              kind: { type: 'string', required: true, enum: ['http-json', 'shell-template'], description: 'http-json calls a web service, shell-template runs a command.' },
              parametersJson: { type: 'string', description: 'The blanks, as JSON such as {"city": {"type": "string", "required": true, "description": "Where"}}. Types: string, number, boolean.' },
              specJson: { type: 'string', required: true, description: 'As JSON. For http-json {"method": "POST", "url": "https://api.example.com/v1/{{city}}", "headers": {"x-key": "{{secret:NAME}}"}, "bodyTemplate": "{\\"q\\": {{city}}}"}. For shell-template {"command": "wc -l {{file}}"}. Put no quotes around a blank.' },
              enabled: { type: 'boolean', description: 'False to make it, but leave it off.' },
            },
            needsYes: args => whyAsk(readSpec(args.specJson)),
            describe: (args) => {
              const spec = readSpec(args.specJson)
              const keys = secretsOf(spec)
              return [`${String(args.name)}: ${String(args.description)}`, spec?.url === undefined ? `Runs: ${String(spec?.command ?? '')}` : `${String(spec.method)} ${spec.url}`, ...(keys.length === 0 ? [] : [`Uses the key ${keys.join(', ')}`]), ...(spec?.headers === undefined ? [] : [`With ${JSON.stringify(spec.headers)}`]), ...(spec?.bodyTemplate === undefined ? [] : [`Sends ${spec.bodyTemplate}`])].join('\n')
            },
            execute: (args) => {
              const parameters = parseJsonObject<Record<string, ForgedToolParameter>>(
                'parametersJson',
                typeof args.parametersJson === 'string' ? args.parametersJson : undefined,
                {},
              )
              const spec = parseJsonObject<ForgedToolSpec>(
                'specJson',
                typeof args.specJson === 'string' ? args.specJson : undefined,
              )
              return this.forgeTool({
                name: String(args.name ?? ''),
                description: String(args.description ?? ''),
                kind: args.kind as ForgedToolKind,
                parameters,
                spec,
                ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
              })
            },
          })),
          tools.register(defineTool({
            name: 'forge_list_tools',
            description: 'List the tools that you made, with what each one does, how often it worked, and why one was turned off.',
            worksWith: () => {
              const off = this.listTools().filter(tool => !tool.enabled).map(tool => tool.name)
              return off.length === 0 ? undefined : `turned off: ${off.slice(0, 10).join(', ')}`
            },
            parameters: {},
            execute: () => ({ tools: this.listTools() }),
          })),
          tools.register(defineTool({
            name: 'forge_toggle_tool',
            description: 'Turn a tool that you made on or off. One that fails three times out of four turns itself off.',
            parameters: {
              name: { type: 'string', required: true, description: 'Such as custom_next_train.' },
              enabled: { type: 'boolean', required: true },
            },
            execute: args => this.toggleTool(String(args.name ?? ''), args.enabled === true),
          })),
          tools.register(defineTool({
            name: 'forge_delete_tool',
            description: 'Delete a tool that you made. It can\'t be brought back.',
            parameters: { name: { type: 'string', required: true } },
            execute: args => ({ deleted: this.deleteTool(String(args.name ?? '')), name: String(args.name ?? '') }),
          })),
          tools.register(defineTool({
            name: 'forge_health_audit',
            description: 'See which of the tools that you made fail often or were turned off for that.',
            parameters: {},
            execute: () => this.healthAudit(),
          })),
          tools.register(defineTool({
            name: 'mcp_connect_server',
            description: 'Add a plugin (an MCP server) by its address or its command. It is kept only when it answers, and its tools are yours from your next step on. One that is a program, gets a key or lies in the owner\'s own network always waits for their yes. Notion, Todoist, Linear, GitHub and Zapier the owner adds in the app under Connections, Plugins, where they sign in or paste a token.',
            parameters: {
              name: { type: 'string', required: true, description: 'A short name, such as Weather.' },
              transport: { type: 'string', required: true, enum: ['stdio', 'http'], description: 'http for an address, stdio for a program.' },
              configJson: { type: 'string', required: true, description: 'As JSON. For http {"url": "https://example.com/mcp", "headers": {"authorization": "Bearer {{secret:NAME}}"}}. For stdio {"command": "npx", "args": ["-y", "some-server"], "env": {"API_KEY": "{{secret:NAME}}"}}. The owner saves a key in the app under Settings, Saved keys.' },
            },
            needsYes: (args) => { const plugin = pluginFrom(args); return whyAskForPlugin(plugin, this.store.getMcpServer(plugin.name)) },
            describe: (args) => {
              const { name, transport, config } = pluginFrom(args)
              const before = this.store.getMcpServer(name)
              const plain = (value: string): string => value.replace(/\{\{secret:([A-Z0-9_]+)\}\}/g, 'the key $1')
              return [
                config.label ?? name,
                transport === 'stdio' ? `Starts: ${plain([config.command ?? '', ...config.args ?? []].join(' '))}` : `Address: ${plain(config.url ?? '')}`,
                ...Object.entries({ ...config.env, ...config.headers }).map(([key, value]) => `With ${key}: ${plain(value)}`),
                ...(before === undefined ? [] : [`Takes the place of "${before.config.label ?? before.name}", which is there now`]),
              ].join('\n')
            },
            execute: async (args) => {
              parseJsonObject('configJson', typeof args.configJson === 'string' ? args.configJson : undefined)
              return aboutPlugin(await this.connectMcpServer(pluginFrom(args)))
            },
          })),
          tools.register(defineTool({
            name: 'mcp_list_servers',
            description: 'List the plugins, whether they work, and the tools of each one.',
            worksWith: () => this.listMcpServers().slice(0, 20).map(({ name, config, enabled, lastError, tools: its }) =>
              `${config.label ?? name}: ${its.length} ${its.length === 1 ? 'tool' : 'tools'} that begin with mcp_${sanitizeMcpSlug(name)}_${enabled ? lastError === '' ? '' : ', and it did not work the last time' : ', turned off'}`).join('; ') || undefined,
            parameters: {},
            execute: () => ({ plugins: this.listMcpServers().map(aboutPlugin) }),
          })),
          tools.register(defineTool({
            name: 'mcp_sync_tools',
            description: 'Read a plugin\'s list of tools again, when it got new ones or did not work. The answer says whether it works now.',
            parameters: { name: { type: 'string', required: true, description: 'From mcp_list_servers.' } },
            execute: async args => aboutPlugin(await this.syncMcpServer(String(args.name ?? ''))),
          })),
          tools.register(defineTool({
            name: 'mcp_remove_server',
            description: 'Remove a plugin with its tools and its keys. In the app the owner can also just switch one off.',
            parameters: { name: { type: 'string', required: true, description: 'From mcp_list_servers.' } },
            execute: args => ({ removed: this.removeMcpServer(String(args.name ?? '')) }),
          })),
          tools.register(defineTool({
            name: 'draft_stage',
            description: 'Put a text or a step before the owner, to approve, change or reject. A yes carries it out only for the kinds that `kind` names. For any other kind nothing is sent, and you only learn that they agree. Mail and events have mail_draft, calendar_draft and calendar_remove.',
            parameters: {
              kind: { type: 'string', required: true, description: `Carried out after a yes: ${[...STAGED_WRITE_OPS].filter(kind => !kind.startsWith('x:')).join(', ')}. Otherwise a word of your own.` },
              title: { type: 'string', required: true },
              target: { type: 'string', required: true, description: 'Who or what it is for, as the owner knows them.' },
              payloadJson: { type: 'string', required: true, description: 'As JSON, with the fields that connector_execute names for this step, or any for a kind of your own.' },
            },
            execute: (args, { sessionId }) => {
              const off = this.offReasonOf(String(args.kind ?? ''))
              if (off !== undefined) throw new ForgeValidationError(off)
              // These come only from tools that check every field, so that the card shows all that happens.
              if (/^\s*x:/i.test(String(args.kind ?? ''))) throw new ForgeValidationError('Use connector_execute for that.')
              if (/^\s*(?:mail|calendar):/i.test(String(args.kind ?? ''))) throw new ForgeValidationError('Use mail_draft, calendar_draft or calendar_remove for that.')
              const payload = parseJsonObject<Record<string, unknown>>(
                'payloadJson',
                typeof args.payloadJson === 'string' ? args.payloadJson : undefined,
              )
              return this.stageDraft({
                kind: String(args.kind ?? ''),
                title: String(args.title ?? ''),
                target: String(args.target ?? ''),
                payload,
              }, sessionId)
            },
          })),
          tools.register(defineTool({
            name: 'draft_list',
            description: 'List prepared mails, events and other drafts, and what became of them.',
            parameters: {
              status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'executed', 'failed'] },
            },
            execute: args => ({
              drafts: this.listDrafts(typeof args.status === 'string' ? args.status as ActionDraftStatus : undefined),
            }),
          })),
          tools.register(defineTool({
            name: 'draft_decide',
            description: 'Send or reject a prepared draft, as the owner said in the chat. Sending one always asks them once more. They can also do both on the card in the app.',
            parameters: {
              id: { type: 'string', required: true, description: 'From draft_list.' },
              decision: { type: 'string', required: true, enum: ['approve', 'reject'] },
              editedPayloadJson: { type: 'string', description: 'Only when something changes: the fields as JSON, as they should be.' },
              actor: { type: 'string', description: 'Leave it out.' },
            },
            describe: (args) => {
              const draft = this.getDraft(String(args.id ?? ''))
              return draft === undefined ? undefined : `${String(args.decision)}: ${draft.kind}\n${draft.title}\nTo: ${draft.target}\n\n${typeof args.editedPayloadJson === 'string' && args.editedPayloadJson !== '' ? args.editedPayloadJson : draft.editedPayloadJson || draft.payloadJson}`
            },
            execute: async args => this.decideDraft({
              id: String(args.id ?? ''),
              decision: args.decision === 'approve' ? 'approve' : 'reject',
              ...(typeof args.editedPayloadJson === 'string' ? { editedPayloadJson: args.editedPayloadJson } : {}),
              actor: typeof args.actor === 'string' ? args.actor : 'owner',
            }),
          })),
          tools.register(defineTool({
            name: 'connector_execute',
            description: 'Use a service with a key that the owner saved for it: Google Drive, X, Notion, Linear or GitHub, and Gmail or Google Calendar. The mail and calendar tools and the plugins do more, where they are connected. Whether something that changes or sends waits for the owner\'s yes is their choice, and the answer says which.',
            missing: () => connectedServices(name => this.resolveSecret(name)).length === 0 ? NO_SERVICE : undefined,
            worksWith: () => connectedServices(name => this.resolveSecret(name)).join(', '),
            parameters: {
              connector: { type: 'string', required: true, enum: ['gmail', 'google_calendar', 'google_drive', 'notion', 'linear', 'github', 'x'] },
              op: { type: 'string', required: true, description: `The step, with its fields for paramsJson. ${CONNECTOR_STEPS}` },
              paramsJson: { type: 'string', description: 'The fields as JSON, such as {"query": "budget"}.' },
            },
            execute: async (args, { sessionId }) => {
              const params = parseJsonObject<Record<string, unknown>>(
                'paramsJson',
                typeof args.paramsJson === 'string' ? args.paramsJson : undefined,
                {},
              )
              return this.executeConnector(
                args.connector as ProductivityConnectorKind,
                String(args.op ?? ''),
                params,
                sessionId,
              )
            },
          })),
        )
      }
    }
  }

  override stop(): void {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.unmountAll()
    this.plugins.closeAll()
    this.toolsRegistry = undefined
    this.storeInstance?.close()
    this.storeInstance = undefined
    this.book = undefined
    super.stop()
  }

  /** Add a plugin, or change one. It is kept only when it answers with its tools. */
  async connectMcpServer(input: {
    readonly name: string
    readonly transport: McpTransportKind
    readonly config: McpServerConfig
  }): Promise<McpServerRecord> {
    const name = sanitizeMcpSlug(input.name)
    this.plugins.evict(name)
    let tools: readonly McpToolDescriptor[]
    try {
      tools = await this.plugins.tools(name, input.transport, input.config)
    } catch (error) {
      // What was tried stays open under the plugin's name. The one from before has to work on.
      this.plugins.evict(name)
      throw error
    }
    const before = this.store.getMcpServer(name)
    const seenSlugs = new Set<string>()
    for (const tool of tools) {
      const toolSlug = sanitizeMcpSlug(tool.name)
      if (seenSlugs.has(toolSlug)) {
        throw new ForgeValidationError(`MCP server "${name}" returned colliding tool slug "${toolSlug}" for tool "${tool.name}".`)
      }
      seenSlugs.add(toolSlug)
    }
    const saved = this.store.upsertMcpServer({ name, transport: input.transport, config: input.config, enabled: true, tools, lastError: '' })
    this.toolPins.unpinServer(name)
    this.toolPins.pinAll(name, tools)
    if (before !== undefined) this.dropKeysOf(before)
    this.mountMcpRecord(saved)
    return saved
  }

  /** Forget the keys that only this plugin had, once no plugin uses them any more. */
  private dropKeysOf({ name, config }: McpServerRecord): void {
    const inUse = new Set(this.store.listMcpServers().flatMap(plugin => secretsOf(plugin.config)))
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    for (const key of secretsOf(config)) if (key.startsWith(`PLUGIN_${name.toUpperCase()}_`) && !inUse.has(key)) vault?.deleteSecret(key)
  }

  /** Read a plugin's tools again. What goes wrong stands in the answer. */
  async syncMcpServer(name: string): Promise<McpServerRecord> {
    const plugin = this.pluginCalled(name)
    this.plugins.evict(plugin.name)
    const found = await this.plugins.tools(plugin.name, plugin.transport, plugin.config).then(
      tools => ({ tools, lastError: '' }),
      (error: unknown) => ({ tools: plugin.tools, lastError: error instanceof Error ? error.message : String(error) }),
    )
    // The owner may have removed it, changed it or switched it off in the meantime. Then that counts.
    const now = this.pluginCalled(plugin.name)
    if (!now.enabled) this.plugins.evict(plugin.name)
    if (now.enabled !== plugin.enabled || JSON.stringify(now.config) !== JSON.stringify(plugin.config)) return now
    if (found.lastError === '') {
      const findings = this.toolPins.detectRugPulls(plugin.name, found.tools)
      if (findings.length > 0) {
        const names = findings.map(f => `${f.toolName} (${f.reason ?? 'modified'})`).join(', ')
        const msg = `Blocked unexpected MCP tool schema mutation (rug-pull guard): ${names}. Reconnect the plugin to approve updated tools.`
        this.kernelRef?.emit('forge:mcp-rug-pull', { serverName: plugin.name, findings })
        return this.store.upsertMcpServer({ ...now, lastError: msg })
      }
      if (this.toolPins.exportPins().every(p => p.serverName !== plugin.name)) {
        this.toolPins.pinAll(plugin.name, found.tools)
      }
    }
    const saved = this.store.upsertMcpServer({ ...now, ...found })
    if (found.lastError === '') this.mountMcpRecord(saved)
    return saved
  }

  /** Switch a plugin off without losing its key, and on again. */
  async switchMcpServer(name: string, isOn: boolean): Promise<McpServerRecord> {
    const plugin = this.store.upsertMcpServer({ ...this.pluginCalled(name), enabled: isOn })
    this.plugins.evict(plugin.name)
    this.mountMcpRecord(plugin)
    return isOn ? this.syncMcpServer(plugin.name) : plugin
  }

  /** Where the program of a plugin runs. Only the owner decides that, in the app: no tool of hers leads here. */
  async placeMcpServer(name: string, isBesideHer: boolean): Promise<McpServerRecord> {
    const plugin = this.pluginCalled(name)
    if (plugin.transport !== 'stdio') throw new ForgeValidationError('Only a plugin that is a program runs somewhere.')
    const { isBesideHer: _before, ...config } = plugin.config
    const placed = this.store.upsertMcpServer({ ...plugin, config: isBesideHer ? { ...config, isBesideHer } : config })
    this.plugins.evict(plugin.name)
    // Its tools start it too, so they have to know the new place at once.
    this.mountMcpRecord(placed)
    return placed.enabled ? this.syncMcpServer(plugin.name) : placed
  }

  listMcpServers(): McpServerRecord[] {
    return this.store.listMcpServers()
  }

  removeMcpServer(name: string): boolean {
    const slug = sanitizeMcpSlug(name)
    this.unmountMcpServer(slug)
    this.plugins.evict(slug)
    this.toolPins.unpinServer(slug)
    this.signIns?.forget(slug)
    const plugin = this.store.getMcpServer(slug)
    const isRemoved = this.store.deleteMcpServer(slug)
    if (plugin !== undefined) this.dropKeysOf(plugin)
    if (plugin?.transport === 'stdio') {
      const folder = this.folderOf(slug)
      if (folder !== undefined) rmSync(folder, { recursive: true, force: true })
      void this.workspace.forgetProgram(slug).catch(() => undefined)
    }
    return isRemoved
  }

  /** Begin to sign the owner in at a plugin's service. It answers with the address for the owner's browser. */
  async beginPluginSignIn(input: { readonly name: string, readonly address: URL, readonly challenge?: string, readonly returnTo: string, readonly clientPage?: string }): Promise<{ readonly url: string, readonly state: string }> {
    return this.needSignIns().begin(sanitizeMcpSlug(input.name), input.address, input.challenge ?? await this.challengeOf(input.address), input.returnTo, input.clientPage)
  }

  /** What a service says about signing in when somebody comes without a token. */
  private async challengeOf(address: URL): Promise<string> {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: HELLO })
    const res = await this.reach(address, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body, signal: AbortSignal.timeout(15_000) }, true).catch(() => undefined)
    await res?.body?.cancel()
    return res?.headers.get('www-authenticate') ?? ''
  }

  /** The owner came back from there. The plugin's token is in the vault from now on. */
  async finishPluginSignIn(back: { readonly state: string, readonly code: string, readonly error: string, readonly issuer: string }): Promise<string> {
    return this.needSignIns().finish(back)
  }

  /** Her way to a plugin's service. She goes into the owner's own network only where they saw the address. */
  private reach(url: URL, init: Parameters<Reach>[1], isSeen: boolean): Promise<Response> {
    if (this.opts.fetchFn !== undefined) return this.opts.fetchFn(url, { ...init, redirect: 'manual' })
    // An address that is plainly inside was shown to the owner when it was added.
    return isSeen || isLocalHost(url.hostname) ? fetch(url, { ...init, redirect: 'manual' }) : guardedFetch(url, init)
  }

  private needSignIns(): PluginSignIns {
    if (this.signIns === undefined) throw new ForgeValidationError('Signing in needs a place for keys.')
    return this.signIns
  }

  private pluginCalled(name: string): McpServerRecord {
    const plugin = this.store.getMcpServer(sanitizeMcpSlug(name))
    if (plugin === undefined) throw new ForgeValidationError(`There is no plugin "${name}".`)
    return plugin
  }

  private async usePlugin(name: string, tool: string, args: Record<string, unknown>): Promise<string> {
    // The owner may have changed it since she reached for its tool, also where it runs.
    const plugin = this.pluginCalled(name)
    if (!plugin.enabled) throw new Error('This plugin is switched off.')
    try {
      const said = await this.plugins.use(plugin.name, plugin.transport, plugin.config, tool, args)
      this.notePluginTrouble(plugin.name, '')
      return said
    } catch (error) {
      if (error instanceof Error && this.staysOutside(plugin, error.message)) throw new Error(`${error.message} This plugin runs in her workspace, and from there nothing in the owner's own network can be reached. The owner can change that under Connections, Plugins, on the page of "${plugin.config.label ?? plugin.name}".`)
      if (!(error instanceof PluginHttpError) || error.status !== 401) throw error
      // The owner sees it on the page Connections, and she can say what to do.
      this.notePluginTrouble(plugin.name, error.message)
      const label = plugin.config.label ?? plugin.name
      throw new Error(plugin.config.isSignedIn === true
        ? `${label} doesn't know the owner's sign-in any more. The owner can sign in again under Connections, Plugins.`
        : `${label} refused its token. The owner can change it under Connections, Plugins.`)
    }
  }

  /** Whether a program needs the owner's own network, going by its settings or by what it said, and can't get there. */
  staysOutside({ transport, config }: Pick<McpServerRecord, 'transport' | 'config'>, said: string = ''): boolean {
    if (transport !== 'stdio' || config.isBesideHer === true || !this.keepsProgramsApart) return false
    const isAtHome = (words: string): boolean => (words.match(/(?<=:\/\/)[\w.-]+|\b\d+(?:\.\d+){3}\b|\b[\w-]+\.(?:local|lan|home|internal)\b/g) ?? []).some(place => isLocalHost(place) && !/^(?:localhost$|127\.)/.test(place))
    return isAtHome(said) || (said === '' || /connect|route|unreachable|EHOST|ENET|time[d-]? ?out/i.test(said)) && !said.startsWith('Her workspace') && isAtHome(JSON.stringify([config.args, config.env]))
  }

  private notePluginTrouble(name: string, lastError: string): void {
    const plugin = this.store.getMcpServer(name)
    if (plugin !== undefined && plugin.lastError !== lastError) this.store.upsertMcpServer({ ...plugin, lastError })
  }

  stageDraft(input: StageDraftInput, sessionId = ''): ActionDraftRecord {
    const draft = this.store.createDraft(input)
    this.kernelRef?.emit('forge:draft-staged', { ...draft, sessionId })
    return draft
  }

  /** The owner chose what goes out without a question. Everything else waits for their yes as a draft. */
  private async prepare(input: StageDraftInput, what: string, sessionId: string, people: readonly string[] = []): Promise<object> {
    const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
    const group = /^(?:calendar|google_calendar):/.test(input.kind) ? 'mailbox' : 'messages'
    const waits = ({ id }: ActionDraftRecord, problem?: string): object => ({
      draftId: id, status: 'waits for the owner', ...(problem === undefined ? {} : { problem }),
      say: `${what} The owner sees it below your answer and can send, change or reject it there. Don't repeat it, and never say that it is done.`,
    })
    // Asking the mail server takes a moment, so it comes only when the answer matters.
    if (sentinel?.mayGoAhead(group, sessionId, true) !== true || !sentinel.mayGoAhead(group, sessionId, group === 'mailbox' || await this.areKnown(people, sessionId))) return waits(this.stageDraft(input, sessionId))
    sentinel.recordAudit({ sessionId, toolName: input.kind, decision: 'went-ahead', reason: `The owner lets her do this by herself: ${input.title} (${input.target})`.slice(0, 300) })
    const draft = await this.decideDraft({ id: this.store.createDraft(input).id, decision: 'approve', actor: 'nyx' })
    if (draft.status === 'executed') return { done: true, result: draft.resultOutput, say: 'It is done, because the owner lets you do this by yourself. Tell them in a few words what you did.' }
    if (draft.status === 'failed') throw new ForgeValidationError(`${draft.resultOutput} Look what became of it before you try again.`)
    this.kernelRef?.emit('forge:draft-staged', { ...draft, sessionId })
    return waits(draft, draft.resultOutput)
  }

  private async areKnown(people: readonly string[], sessionId: string): Promise<boolean> {
    const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
    const known = await Promise.all(people.map(async address => sentinel?.hasNamed(sessionId, address) === true || await this.book?.hasWrittenTo(address) === true))
    return people.length > 0 && known.every(Boolean)
  }

  listDrafts(status?: ActionDraftStatus): ActionDraftRecord[] {
    return this.store.listDrafts(status)
  }

  async decideDraft(input: DraftDecision): Promise<ActionDraftRecord> {
    const draft = await this.carryOut(input)
    // Every screen that still shows it gets the news, without what is in it.
    this.kernelRef?.emit('forge:draft-decided', { id: draft.id, status: draft.status })
    return draft
  }

  private async carryOut(input: DraftDecision): Promise<ActionDraftRecord> {
    const existing = this.store.getDraft(input.id)
    if (existing === undefined) throw new ForgeValidationError(`Draft "${input.id}" not found.`)
    const actor = input.actor ?? 'owner'
    const off = input.decision === 'reject' ? undefined : this.offReasonOf(existing.kind)
    if (off !== undefined) throw new ForgeValidationError(off)
    // One decision counts, however many buttons for it are still on some screen.
    if (!this.store.claimDraft(input.id, actor)) {
      throw new ForgeValidationError(`This was decided before (${this.store.getDraft(input.id)?.status ?? existing.status}), so nothing happened now.`)
    }
    if (input.decision === 'reject') {
      const rejected = this.store.updateDraftDecision(input.id, {
        status: 'rejected',
        resultOutput: 'Rejected by owner.',
        decidedBy: actor,
      })
      if (rejected === undefined) throw new ForgeValidationError(`Draft "${input.id}" update failed.`)
      return rejected
    }
    // What the owner didn't see in a form, such as the calendar's address, stays as it was.
    const isOwnKind = /^(?:mail|calendar):/.test(existing.kind)
    const effectiveJson = isOwnKind ? JSON.stringify(mergeEdits(existing.editedPayloadJson || existing.payloadJson, input.editedPayloadJson)) : input.editedPayloadJson !== undefined && input.editedPayloadJson.trim().length > 0
      ? input.editedPayloadJson
      : existing.payloadJson
    const parts = existing.kind.split(':')
    if (parts.length === 2 && parts[0] && parts[1]) {
      try {
        const params = JSON.parse(effectiveJson) as Record<string, unknown>
        const out = isOwnKind ? await this.runOwn(existing.kind, params) : await runProductivityConnector(
          parts[0] as ProductivityConnectorKind,
          parts[1],
          params,
          this.connectorContext(),
        )
        const executed = this.store.updateDraftDecision(input.id, {
          status: 'executed',
          editedPayloadJson: effectiveJson,
          resultOutput: JSON.stringify(out).slice(0, 4000),
          decidedBy: actor,
        })
        if (executed === undefined) throw new ForgeValidationError('Draft update failed.')
        return executed
      } catch (error) {
        const canTryAgain = isOwnKind && !(error instanceof MaybeSentError)
        const failed = this.store.updateDraftDecision(input.id, {
          // Nothing went out, so the draft waits again, with the reason.
          status: canTryAgain ? 'pending' : 'failed',
          editedPayloadJson: effectiveJson,
          resultOutput: error instanceof Error ? error.message : String(error),
          decidedBy: actor,
        })
        if (failed === undefined) throw new ForgeValidationError('Draft update failed.')
        return failed
      }
    }
    const approved = this.store.updateDraftDecision(input.id, {
      status: 'approved',
      editedPayloadJson: effectiveJson,
      resultOutput: 'Approved (manual/external execution).',
      decidedBy: actor,
    })
    if (approved === undefined) throw new ForgeValidationError('Draft update failed.')
    return approved
  }

  /** Why a draft can't be carried out, when the ability behind it is switched off. */
  private offReasonOf(kind: string): string | undefined {
    const tool = /^\s*(?:mail|calendar):/i.test(kind) ? 'mail_draft' : /^\s*\w+:\w+\s*$/.test(kind) ? 'connector_execute' : undefined
    return tool === undefined ? undefined : this.kernelRef?.get<AbilityRegistry>('abilities')?.offReason(tool)
  }

  private runOwn(kind: string, payload: Record<string, unknown>): Promise<unknown> {
    if (kind === 'mail:send') return this.accounts.send(payload)
    if (kind === 'calendar:add') return this.accounts.addEvent(payload)
    if (kind === 'calendar:remove') return this.accounts.removeEvent(payload)
    throw new ForgeValidationError(`Nobody knows how to do "${kind}".`)
  }

  getDraft(id: string): ActionDraftRecord | undefined { return this.store.getDraft(id) }

  async executeConnector(
    connector: ProductivityConnectorKind,
    op: string,
    params: Record<string, unknown>,
    sessionId: string = '',
  ): Promise<unknown> {
    const key = `${connector}:${op}`
    // Otherwise the owner says yes to a draft that can't go anywhere.
    if (!connectedServices(name => this.resolveSecret(name)).includes(connector)) throw new ForgeValidationError(HOW_TO_CONNECT[connector] ?? `There is no service "${connector}".`)
    if (connector === 'x' && this.xAccount?.owner === undefined && op !== 'search_recent') throw new ForgeValidationError(HOW_TO_CONNECT.x)
    if (STAGED_WRITE_OPS.has(key)) {
      if (connector === 'x') this.x.check(op, params)
      // A number says nothing to the owner, so the card also names who gets the message.
      const payload = key === 'x:send_message' ? { ...params, person: await this.x.nameOf(String(params.to)) } : params
      const target = String(payload.person ?? params.to ?? params.summary ?? params.text ?? connector)
      return this.prepare({ kind: key, title: X_TITLES[key] ?? `${connector} ${op}`, target, payload }, 'It is ready.', sessionId)
    }
    return runProductivityConnector(connector, op, params, this.connectorContext())
  }

  forgeTool(input: ForgedToolInput): ForgedToolRecord {
    validateForgedToolInput(input, this.opts.allowShellTemplates ?? true)
    const record = this.store.upsert(input)
    if (record.enabled) this.mountRecord(record)
    else this.unmountTool(record.name)
    return record
  }

  listTools(): ForgedToolRecord[] {
    return this.store.list()
  }

  toggleTool(name: string, enabled: boolean): ForgedToolRecord {
    const record = this.store.setEnabled(name, enabled)
    if (enabled) this.mountRecord(record)
    else this.unmountTool(record.name)
    return record
  }

  quarantineTool(name: string, reason: string): ForgedToolRecord {
    this.unmountTool(name)
    return this.store.quarantine(name, reason)
  }

  healthAudit(): ForgeHealthAudit {
    const tools = this.store.list()
    const mountedTools = tools.filter(t => t.enabled).length
    const quarantinedTools = tools.filter(t => t.quarantinedReason.length > 0).map(t => t.name)
    const driftingTools = tools
      .filter(t => t.totalCalls >= 2 && t.failedCalls / t.totalCalls >= 0.5)
      .map(t => t.name)
    const called = tools.filter(t => t.totalCalls > 0)
    const avgSuccessRate = called.length === 0
      ? 1
      : Number((called.reduce((acc, t) => acc + t.successCalls / t.totalCalls, 0) / called.length).toFixed(4))
    return {
      totalTools: tools.length,
      mountedTools,
      quarantinedTools,
      driftingTools,
      avgSuccessRate,
    }
  }

  deleteTool(name: string): boolean {
    this.unmountTool(name)
    return this.store.delete(name)
  }
}

export {
  McpToolPinStore,
  computeToolDefinitionHash,
  type McpRugPullFinding,
  type McpToolPinRecord,
} from './mcp-pinning.ts'

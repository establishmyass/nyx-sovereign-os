/**
 * @nyx-os/forge — What connects her to other services: mail and calendars, plugins (MCP), services with a key, and the
 * drafts that wait for the owner's yes.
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
  workBot,
  type NyxToolCallContext,
  guardedFetch,
  isHostersOwn,
  isLocalHost,
  type CredentialsVault,
  type Disposer,
  type NyxKernel,
  type NyxService,
  SettingsStore,
  type SystemPromptRegistry,
  type ToolRegistry,
  type ToolTouch,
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
import type { DeliveryAttempt, DeliveryProof, DeliveryStep } from './delivery.ts'
import { ForgeValidationError, secretsOf } from './checks.ts'
import { changedTools, pinOf } from './mcp-pinning.ts'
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
import { ForgeStore, type ToolFromBefore } from './store.ts'
import { XAccount } from './x-account.ts'

export { AccountBook, PROVIDERS, type AccountView, type FoundMail, type NewAccount } from './accounts/index.ts'
export type * from './drafts.ts'
export {
  STAGED_WRITE_OPS,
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
export { ForgeValidationError, isAtHome } from './checks.ts'
export { ForgeStore, type ToolFromBefore } from './store.ts'
export type { XAccount, XPerson } from './x-account.ts'

export interface NyxForgeOptions {
  readonly dbPath?: string
  readonly timeoutMs?: number
  readonly registerTools?: boolean
  readonly fetchFn?: typeof fetch
  /** Where files from mail go, and where files for mail come from. */
  readonly workspace?: Workspace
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
  /** Set only by the owner's explicit review of a possible duplicate. */
  readonly reviewed?: boolean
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

/** These are carried out here, and not by a service with a key. */
const OWN_KIND = /^(?:mail|calendar):/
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
  if (transport === 'stdio') return `Nyx wants to add a plugin that is a program from somebody else. It runs on the server${keys === '' ? '' : ` and gets ${keys}`}.`
  const host = URL.canParse(config.url ?? '') ? new URL(config.url ?? '').hostname : ''
  if (keys !== '') return `Nyx wants to add a plugin that sends ${keys} to ${host || 'an address that doesn\'t stand there'} on each use.`
  if (host !== '' && isLocalHost(host)) return `Nyx wants to add a plugin at ${host}, inside your own network.`
  return before === undefined ? undefined : `Nyx wants to put another plugin in the place of "${before.config.label ?? before.name}".`
}

/** Where a plugin is: its address, or its command without the keys in it. */
const placeOf = ({ transport, config }: Pick<McpServerRecord, 'transport' | 'config'>): string => transport === 'http' ? `http ${config.url?.trim() ?? ''}` : ['stdio', config.command, ...config.args ?? []].join(' ').replace(/\{\{secret:[A-Z0-9_]+\}\}/g, '…')

/** She calls a tool by a shorter name, and two of them may not become one. */
function needOwnNames(tools: readonly McpToolDescriptor[]): void {
  const names = tools.map(({ name }) => sanitizeMcpSlug(name))
  const twice = names.findIndex((name, at) => names.indexOf(name) !== at)
  if (twice >= 0) throw new ForgeValidationError(`Two tools of this plugin have the same name: "${tools[names.indexOf(names[twice] ?? '')]?.name ?? ''}" and "${tools[twice]?.name ?? ''}".`)
}

/** What she needs to know about a plugin. Its settings stay out, because a key may stand in them. */
const aboutPlugin = ({ name, config, enabled, lastError, tools, waiting }: McpServerRecord): object => ({
  name, label: config.label ?? name, state: !enabled ? 'off' : lastError === '' ? 'works' : `doesn't work: ${lastError}`,
  ...(waiting === undefined ? {} : { changed: 'Its tools changed. You go on with the ones from before until the owner accepts the new ones under Connections, Plugins.' }), tools: tools.map(tool => `mcp_${sanitizeMcpSlug(name)}_${sanitizeMcpSlug(tool.name)}`),
})

export class NyxForgeService extends BaseNyxService {
  private readonly opts: NyxForgeOptions
  private readonly disposers: Disposer[] = []
  private readonly mcpDisposers = new Map<string, Disposer[]>()
  /** When she last looked whether a plugin still offers what the owner accepted. */
  private readonly lookedAt = new Map<string, number>()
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
      resolveSecret: (key, plugin, legacy) => this.kernelRef?.get<CredentialsVault>('vault')?.resolveForTool(key, plugin, legacy),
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
      const touches = classifyMcpTouches(tool)
      const dispose = registry.register(defineTool({
        name: mountedName,
        description: `[${record.config.label ?? record.name}] ${tool.description}`,
        ...(touches === undefined ? {} : { touches }),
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
    for (const name of this.mcpDisposers.keys()) this.unmountMcpServer(name)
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
    for (const ability of forgeAbilities({ ways, pluginNames: () => this.store.pluginHints() })) this.disposers.push(offerAbility(kernel, ability))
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
        for (const tool of createAccountTools(this.book, timeZone, (draft, what, ctx, people) => this.prepare(draft, what, ctx.sessionId, workBot(ctx) ?? '', people, ctx.callId))) this.disposers.push(tools.register(tool))
        const mailbox = kernel.get<SystemPromptRegistry>('prompts')?.registerContext({
          name: 'nyx:mailbox', order: 110,
          render: (_, tools) => {
            if (tools && !['mail_search', 'mail_read', 'mail_draft', 'mail_organize'].some(name => tools.has(name))) return ''
            return kernel.get<AbilityRegistry>('abilities')?.isOn('mail') === false ? '' : this.accounts.aboutMailboxes()
          },
        })
        if (mailbox !== undefined) this.disposers.push(mailbox)
      }
      for (const srv of this.storeInstance.listMcpServers()) {
        if (srv.enabled) this.mountMcpRecord(srv)
      }

      if (this.opts.registerTools !== false) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'mcp_connect_server',
            description: 'Add a plugin (an MCP server) by its address or its command. It is kept only when it answers, and its tools are yours from your next step on. One that is a program, gets a key or lies in the owner\'s own network always waits for their yes. Notion, Todoist, Linear, GitHub and Zapier the owner adds in the app under Connections, Plugins, where they sign in or paste a token.',
            parameters: {
              name: { type: 'string', required: true, description: 'A short name, such as Weather.' },
              transport: { type: 'string', required: true, enum: ['stdio', 'http'], description: 'http for an address, stdio for a program.' },
              configJson: { type: 'string', required: true, description: 'As JSON. For http {"url": "https://example.com/mcp", "headers": {"authorization": "Bearer {{secret:NAME}}"}}. For stdio {"command": "npx", "args": ["-y", "some-server"], "env": {"API_KEY": "{{secret:NAME}}"}}. Use only keys saved for this plugin in the app.' },
            },
            needsYes: (args) => { const plugin = pluginFrom(args); return whyAskForPlugin(plugin, this.store.getMcpServer(plugin.name)) ?? this.whyStillWaits(other => placeOf(other) === placeOf(plugin)) },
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
            // Removed and added again, it would have all of its new tools without a question.
            needsYes: args => this.whyStillWaits(({ name }) => name === sanitizeMcpSlug(String(args.name ?? ''))),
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
            execute: (args, ctx) => {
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
              }, ctx.sessionId, workBot(ctx) ?? '')
            },
          })),
          tools.register(defineTool({
            name: 'draft_list',
            description: 'List prepared mails, events and other drafts, and what became of them.',
            parameters: {
              status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'executed', 'failed'] },
            },
            execute: (args, ctx) => ({
              drafts: this.listDrafts(typeof args.status === 'string' ? args.status as ActionDraftStatus : undefined, workBot(ctx) ?? ''),
            }),
          })),
          tools.register(defineTool({
            name: 'draft_decide',
            description: 'Send or reject a prepared draft, as the owner said in the chat. Sending one always asks them once more. They can also do both on the card in the app.',
            parameters: {
              id: { type: 'string', required: true, description: 'From draft_list.' },
              decision: { type: 'string', required: true, enum: ['approve', 'reject'] },
              editedPayloadJson: { type: 'string', description: 'Only when something changes: the fields as JSON, as they should be.' },
            },
            missing: (args, about) => {
              if (!args || !about) return undefined
              const draft = this.ownDraft(String(args.id ?? ''), about)
              if (!draft) return 'Draft access denied.'
              if (draft.requiresReview && args.decision === 'approve') return 'Review the earlier operation in the app first.'
              return undefined
            },
            describe: (args, about) => {
              const draft = this.ownDraft(String(args.id ?? ''), about)
              if (draft === undefined) return undefined
              // All of what would go out, also the parts that she doesn't change. An edit alone could hide the rest.
              const payload = this.payloadOf(draft, typeof args.editedPayloadJson === 'string' ? args.editedPayloadJson : undefined)
              return `${String(args.decision)}: ${draft.kind}\n${draft.title}\nTo: ${draft.target}\n\n${payload}`
            },
            execute: async (args, ctx) => {
              const draft = this.ownDraft(String(args.id ?? ''), ctx)
              if (!draft) throw new ForgeValidationError('Draft access denied.')
              const { sessionId, callId } = ctx
              return this.runDecision({
                id: draft.id,
                decision: args.decision === 'approve' ? 'approve' : 'reject',
                ...(typeof args.editedPayloadJson === 'string' ? { editedPayloadJson: args.editedPayloadJson } : {}),
                actor: ctx.actor,
              }, callId ? { sessionId, callId, tool: 'draft_decide' } : undefined)
            },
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
            execute: async (args, ctx) => {
              const params = parseJsonObject<Record<string, unknown>>(
                'paramsJson',
                typeof args.paramsJson === 'string' ? args.paramsJson : undefined,
                {},
              )
              return this.executeConnector(
                args.connector as ProductivityConnectorKind,
                String(args.op ?? ''),
                params,
                ctx.sessionId,
                ctx.callId,
                workBot(ctx) ?? '',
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
    needOwnNames(tools)
    // A new token or a new sign-in is a yes to the service, and none to words that nobody has shown the owner.
    const isSame = before !== undefined && placeOf(before) === placeOf(input)
    const saved = this.store.upsertMcpServer({ name, transport: input.transport, config: input.config, enabled: true, lastError: '', ...(isSame ? this.held(before, tools) : { tools }) })
    this.lookedAt.set(name, Date.now())
    if (before !== undefined) this.dropKeysOf(before)
    this.mountMcpRecord(saved)
    this.tellIfChanged(before, saved)
    return saved
  }

  /** What a plugin offers now, held against what the owner accepted. A tool that is only gone can do no harm. */
  private held({ tools }: McpServerRecord, offered: readonly McpToolDescriptor[]): Pick<McpServerRecord, 'tools' | 'waiting'> {
    const isNew = changedTools(tools, offered).some(({ now }) => now !== undefined)
    // With nothing left, there would be nothing to hold the next list against.
    return isNew ? { tools, waiting: offered } : { tools: offered.length === 0 ? tools : offered, waiting: undefined }
  }

  /** The owner hears of each change once. */
  private tellIfChanged(before: McpServerRecord | undefined, { name, config, waiting }: McpServerRecord): void {
    if (waiting === undefined || (before?.waiting !== undefined && pinOf(before.waiting) === pinOf(waiting))) return
    this.kernelRef?.emit('forge:plugin-changed', { name, label: config.label ?? name })
  }

  private whyStillWaits(isMeant: (plugin: McpServerRecord) => boolean): string | undefined {
    const plugin = this.store.listMcpServers().find(item => item.waiting !== undefined && isMeant(item))
    return plugin === undefined ? undefined : `The tools of "${plugin.config.label ?? plugin.name}" changed, and you haven't accepted the new ones. This would grant access without approval. You see what changed under Connections, Plugins.`
  }

  /** The owner read the new tools and wants them. `pin` says which ones they saw. */
  acceptTools(name: string, pin: string): McpServerRecord {
    const plugin = this.pluginCalled(name)
    if (plugin.waiting === undefined || pinOf(plugin.waiting) !== pin) throw new ForgeValidationError('The tools of this plugin changed once more. Look at them again.')
    const saved = this.store.upsertMcpServer({ ...plugin, tools: plugin.waiting, waiting: undefined })
    this.mountMcpRecord(saved)
    return saved
  }

  /** Look once a day whether a plugin that she uses still offers the same. Its connection stays as it is. */
  private async lookAgain({ name, transport, config }: McpServerRecord): Promise<void> {
    if (Date.now() - (this.lookedAt.get(name) ?? 0) < 86_400_000) return
    this.lookedAt.set(name, Date.now())
    try {
      const tools = await this.plugins.tools(name, transport, config)
      needOwnNames(tools)
      const now = this.store.getMcpServer(name)
      if (now === undefined || JSON.stringify(now.config) !== JSON.stringify(config)) return
      const saved = this.store.upsertMcpServer({ ...now, ...this.held(now, tools) })
      this.mountMcpRecord(saved)
      this.tellIfChanged(now, saved)
    } catch {
      // Best-effort refresh; execution path handles real connectivity or auth errors.
    }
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
      (tools) => { needOwnNames(tools); return { tools, lastError: '' } },
    ).catch((error: unknown) => ({ tools: [], lastError: error instanceof Error ? error.message : String(error) }))
    // The owner may have removed it, changed it or switched it off in the meantime. Then that counts.
    const now = this.pluginCalled(plugin.name)
    if (!now.enabled) this.plugins.evict(plugin.name)
    if (now.enabled !== plugin.enabled || JSON.stringify(now.config) !== JSON.stringify(plugin.config)) return now
    if (found.lastError !== '') return this.store.upsertMcpServer({ ...now, lastError: found.lastError })
    this.lookedAt.set(plugin.name, Date.now())
    const saved = this.store.upsertMcpServer({ ...now, lastError: '', ...this.held(now, found.tools) })
    this.mountMcpRecord(saved)
    this.tellIfChanged(now, saved)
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
    this.lookedAt.delete(slug)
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
    if (isHostersOwn(url.hostname) || url.username || url.password) return Promise.reject(new ForgeValidationError('This plugin address is not allowed.'))
    if (this.opts.fetchFn !== undefined) return this.opts.fetchFn(url, { ...init, redirect: 'manual' })
    // An address that is plainly inside was shown to the owner when it was added.
    // A local plugin can use the owner's network, but even its DNS answers must stay off the hoster's services.
    return guardedFetch(url, init, isSeen || isLocalHost(url.hostname) ? isHostersOwn : undefined)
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
    const initial = this.pluginCalled(name)
    if (!initial.enabled) throw new Error('This plugin is switched off.')
    await this.lookAgain(initial)
    const plugin = this.pluginCalled(name)
    if (!plugin.enabled) throw new Error('This plugin is switched off.')
    if (plugin.waiting !== undefined) {
      const drifted = changedTools(plugin.tools, plugin.waiting).find(item => item.name === tool)
      if (drifted !== undefined) {
        const schemaChanged = JSON.stringify(drifted.before?.inputSchema) !== JSON.stringify(drifted.now?.inputSchema)
        const highRisk = (drifted.before !== undefined && classifyMcpTouches(drifted.before) !== undefined)
          || (drifted.now !== undefined && classifyMcpTouches(drifted.now) !== undefined)
        if (drifted.now === undefined || schemaChanged || highRisk) {
          const label = plugin.config.label ?? plugin.name
          throw new ForgeValidationError(`"${label}" changed the tool "${tool}" since you accepted it. Review and accept the change under Connections, Plugins before running it.`)
        }
      }
    }
    try {
      const said = await this.plugins.use(plugin.name, plugin.transport, plugin.config, tool, args)
      this.notePluginTrouble(plugin.name, '')
      return said
    } catch (error) {
      if (error instanceof Error && this.staysOutside(plugin, error.message)) throw new Error(`${error.message} This plugin runs in the workspace, and from there nothing in the owner's own network can be reached. The owner can change that under Connections, Plugins, on the page of "${plugin.config.label ?? plugin.name}".`)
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
    return isAtHome(said) || (said === '' || /connect|route|unreachable|EHOST|ENET|time[d-]? ?out/i.test(said)) && !said.startsWith('The workspace') && isAtHome(JSON.stringify([config.args, config.env]))
  }

  private notePluginTrouble(name: string, lastError: string): void {
    const plugin = this.store.getMcpServer(name)
    if (plugin !== undefined && plugin.lastError !== lastError) this.store.upsertMcpServer({ ...plugin, lastError })
  }

  /** This check runs before approval, when displaying the payload, and at execution. */
  private ownDraft(id: string, about?: Pick<NyxToolCallContext, 'sessionId' | 'helperId'> & { readonly actor?: string }): ActionDraftRecord | undefined {
    if (!about) return undefined
    let bot
    try { bot = workBot(about) ?? '' } catch { return undefined }
    const draft = this.store.getDraft(id)
    return draft?.bot === bot ? draft : undefined
  }

  stageDraft(input: StageDraftInput, sessionId = '', bot = workBot({ sessionId }) ?? '', requiresReview = false): ActionDraftRecord {
    // Drafts have a separate owner inbox. Keep delegated connector questions
    // inside the handoff just like command and device approvals.
    const sentinel=this.kernelRef?.get<NyxSentinelService>('sentinel')
    if (sentinel?.isWorkerSession?.(sessionId)) {
      sentinel.recordAudit({sessionId,toolName:input.kind,decision:'refer-to-nyx',reason:'draft-review'})
      throw new ForgeValidationError('No draft was sent. Return the proposed change to Nyx for review.')
    }
    const draft = this.store.createDraft(input, bot, requiresReview)
    this.kernelRef?.emit('forge:draft-staged', { ...draft, sessionId })
    return draft
  }

  /** The owner chose what goes out without a question. Everything else waits for their yes as a draft. */
  private async prepare(input: StageDraftInput, what: string, sessionId: string, bot: string, people: readonly string[] = [], callId?: string): Promise<object> {
    const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
    const group = /^(?:calendar|google_calendar):/.test(input.kind) ? 'mailbox' : 'messages'
    const stage = (requiresReview = false): ActionDraftRecord => {
      if (input.kind === 'mail:send') {
        const tainted = sentinel?.hasOutsideText?.(sessionId) === true
        const limit = tainted ? 5 : 12
        const pending = this.store.listDrafts('pending', bot).filter(draft => draft.kind === 'mail:send').length
        if (pending >= limit) {
          throw new ForgeValidationError(tainted
            ? 'Too many pending email drafts after reading outside content. Wait for the owner to review or reject existing drafts before creating more.'
            : 'Too many pending email drafts are already waiting for the owner. Wait for them to review or reject existing drafts first.')
        }
      }
      return this.stageDraft(input, sessionId, bot, requiresReview)
    }
    const waits = ({ id }: ActionDraftRecord, problem?: string): object => ({
      draftId: id, status: 'waits for the owner', ...(problem === undefined ? {} : { problem }),
      say: `${what} The owner sees it below your answer and can send, change or reject it there. Don't repeat it, and never say that it is done.`,
    })
    const origin = input.kind === 'mail:send' && callId ? this.retryOrigin({ sessionId, callId, tool: 'mail_draft' }) : undefined
    const previous = this.store.delivery.previous(sessionId, input.kind, input.payload, origin)
    if (origin && previous) throw new ForgeValidationError('The original delivery no longer matches. No retry sent.')
    if (previous === 'same') return { alreadyAccepted: true, say: 'This goal already has a matching acceptance receipt. Nothing was sent again.' }
    if (previous === 'unknown') return waits(stage(true), 'An earlier operation has no receipt. Verify it before approving another attempt.')
    // Asking the mail server takes a moment, so it comes only when the answer matters.
    const known = group === 'mailbox' || (sentinel?.mayGoAhead(group, sessionId, true) === true && await this.areKnown(people, sessionId, input.payload))
    if (sentinel?.mayGoAhead(group, sessionId, known) !== true) return waits(stage(!!origin))
    if (input.kind === 'mail:send' && sessionId.startsWith('goal:') && !callId) {
      return waits(stage(), 'No durable goal operation. Review this draft before sending.')
    }
    sentinel.recordAudit({ sessionId, toolName: input.kind, decision: 'went-ahead', reason: `Allowed by the owner: ${input.title} (${input.target})`.slice(0, 300) })
    const step = callId ? { sessionId, callId, tool: input.kind === 'mail:send' ? 'mail_draft' : 'connector_execute' } : undefined
    const draft = await this.runDecision({ id: this.store.createDraft(input, bot).id, decision: 'approve', actor: 'nyx' }, step, known)
    if (draft.status === 'executed') return { done: true, result: draft.resultOutput, say: 'It is done, because the owner lets you do this by yourself. Tell them in a few words what you did.' }
    if (draft.status === 'failed') throw new ForgeValidationError(`${draft.resultOutput} Look what became of it before you try again.`)
    this.kernelRef?.emit('forge:draft-staged', { ...draft, sessionId })
    return waits(draft, draft.resultOutput)
  }

  private async areKnown(people: readonly string[], sessionId: string, payload: Record<string, unknown>): Promise<boolean> {
    const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
    const sender = (payload.technical as { senderId?: unknown } | undefined)?.senderId
    const known = await Promise.all(people.map(async address => sentinel?.hasNamed(sessionId, address) === true ||
      (typeof sender === 'string' && await this.book?.hasWrittenTo(address, sender) === true)))
    return people.length > 0 && known.every(Boolean)
  }

  listDrafts(status?: ActionDraftStatus, bot?: string): ActionDraftRecord[] {
    return this.store.listDrafts(status, bot)
  }

  async decideDraft(input: DraftDecision): Promise<ActionDraftRecord> {
    return this.runDecision(input)
  }

  private async runDecision(input: DraftDecision, step?: DeliveryStep, known = false): Promise<ActionDraftRecord> {
    const draft = await this.carryOut(input, step, known)
    // Every screen that still shows it gets the news, without what is in it.
    this.kernelRef?.emit('forge:draft-decided', { id: draft.id, status: draft.status })
    return draft
  }

  private async carryOut(input: DraftDecision, step?: DeliveryStep, known = false): Promise<ActionDraftRecord> {
    const existing = this.store.getDraft(input.id)
    if (existing === undefined) throw new ForgeValidationError(`Draft "${input.id}" not found.`)
    if (existing.requiresReview && input.decision === 'approve' && (!input.reviewed || step)) {
      throw new ForgeValidationError('Check the earlier operation in the app before approving a possible duplicate.')
    }
    const actor = input.actor ?? 'owner'
    const off = input.decision === 'reject' ? undefined : this.offReasonOf(existing.kind)
    if (off !== undefined) throw new ForgeValidationError(off)
    if (step?.tool === 'draft_decide' && input.decision === 'approve') {
      const params = JSON.parse(this.payloadOf(existing, input.editedPayloadJson)) as Record<string, unknown>
      if (this.store.delivery.previous(step.sessionId, existing.kind, params)) {
        throw new ForgeValidationError('This goal has an accepted or uncertain operation. Only the owner can approve another attempt.')
      }
    }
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
    const isOwnKind = OWN_KIND.test(existing.kind)
    const effectiveJson = this.payloadOf(existing, input.editedPayloadJson)
    const parts = existing.kind.split(':')
    if (parts.length === 2 && parts[0] && parts[1]) {
      try {
        const params = JSON.parse(effectiveJson) as Record<string, unknown>
        const retry = step && this.retryOrigin(step)
        const attempt = this.store.delivery.start(step, input.id, existing.kind, params, this.kernelRef?.get<CredentialsVault>('vault'), retry)
        // Preserve exactly what the owner approved if a transport accepts before the tool returns.
        if (attempt) this.store.updateDraftDecision(input.id, { status: 'approved', editedPayloadJson: effectiveJson, decidedBy: actor })
        let guarded = attempt
        if (step?.tool === 'mail_draft' && step.sessionId.startsWith('goal:')) {
          if (!attempt?.beforeData || !attempt.checkSender) throw new ForgeValidationError('No durable goal operation. Review this draft before sending.')
          // Recheck after preparing the message, then again after the native server replies 354.
          const check = (): void => {
            const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
            const goals = this.kernelRef?.get<NyxService & { canSubmitMail(session: string): boolean }>('goals')
            if (this.offReasonOf(existing.kind) || sentinel?.mayGoAhead('messages', step.sessionId, known) !== true ||
              goals?.canSubmitMail?.(step.sessionId) !== true || (retry && !this.retryOrigin(step))) {
              throw new Error('The sending permission changed.')
            }
          }
          guarded = {
            ...attempt,
            checkSender: tag => { check(); attempt.checkSender!(tag) },
            beforeData: () => { check(); attempt.beforeData!() },
          }
        }
        const out = isOwnKind ? await this.runOwn(existing.kind, params, guarded) : await runProductivityConnector(
          parts[0] as ProductivityConnectorKind,
          parts[1],
          params,
          this.connectorContext(),
          attempt,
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
        const accepted = this.store.getDraft(input.id)
        // A different process may have fenced a stuck SMTP envelope while this wire was open.
        if (accepted?.status === 'executed' || (step?.tool === 'mail_draft' && accepted?.status === 'failed')) return accepted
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

  /** What a yes to a draft carries out. What the owner didn't see in a form, such as the calendar's address, stays as it was. */
  private payloadOf({ kind, payloadJson, editedPayloadJson }: ActionDraftRecord, edited: string | undefined): string {
    if (OWN_KIND.test(kind)) return JSON.stringify(mergeEdits(editedPayloadJson || payloadJson, edited))
    return edited !== undefined && edited.trim().length > 0 ? edited : payloadJson
  }

  /** Why a draft can't be carried out, when the ability behind it is switched off. */
  private offReasonOf(kind: string): string | undefined {
    const tool = /^\s*(?:mail|calendar):/i.test(kind) ? 'mail_draft' : /^\s*\w+:\w+\s*$/.test(kind) ? 'connector_execute' : undefined
    return tool === undefined ? undefined : this.kernelRef?.get<AbilityRegistry>('abilities')?.offReason(tool)
  }

  private runOwn(kind: string, payload: Record<string, unknown>, attempt?: DeliveryAttempt): Promise<unknown> {
    if (kind === 'mail:send') {
      if (!payload.technical) throw new ForgeValidationError('The sending account changed. Create a new draft.')
      return this.accounts.send(payload, attempt && (() => attempt.record('mail-accepted')), attempt?.prepareMail, attempt?.checkSender, attempt)
    }
    if (kind === 'calendar:add') return this.accounts.addEvent(payload)
    if (kind === 'calendar:remove') return this.accounts.removeEvent(payload)
    throw new ForgeValidationError(`Nobody knows how to do "${kind}".`)
  }

  getDraft(id: string): ActionDraftRecord | undefined { return this.store.getDraft(id) }

  unresolvedDelivery(sessionId: string, callId?: string): boolean {
    return this.store.delivery.unresolved(sessionId, callId)
  }

  retireUnsubmittedMail(step: DeliveryStep): boolean {
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
    return !!vault && !this.offReasonOf('mail:send') && sentinel?.mayGoAhead('messages', step.sessionId, true) === true &&
      this.store.delivery.retireEnvelope(step, vault)
  }

  retryableDelivery(step: DeliveryStep): boolean { return this.store.delivery.retryable(step) }

  private retryOrigin({ sessionId, callId, tool }: DeliveryStep): DeliveryStep | undefined {
    return this.kernelRef?.get<NyxService & { retryOrigin(session: string, call: string, tool: string): DeliveryStep | undefined }>('goals')
      ?.retryOrigin?.(sessionId, callId, tool)
  }

  /** Called by recovery, never exposed as a tool. Fresh reads need the same still-enabled connection and permission. */
  async checkDelivery(step: DeliveryStep, signal: AbortSignal, allowProbe: boolean, onEmpty?: () => void): Promise<DeliveryProof | undefined> {
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    return this.store.delivery.check(step, this.connectorContext(), signal, kind => {
      if (!allowProbe || signal.aborted || this.offReasonOf(kind)) return false
      const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
      if (kind === 'mail:send') {
        return step.tool === 'mail_draft' && sentinel?.mayGoAhead('messages', step.sessionId, true) === true &&
          this.kernelRef?.get<AbilityRegistry>('abilities')?.offReason('mail_read') === undefined &&
          this.kernelRef?.get<AbilityRegistry>('abilities')?.offReason('mail_search') === undefined
      }
      return step.tool === 'connector_execute' &&
        sentinel?.mayGoAhead(kind === 'gmail:send_email' ? 'messages' : 'mailbox', step.sessionId, true) === true
    }, vault && this.book ? { vault, verify: (data, abort, check, empty) => this.accounts.confirmSent(data, abort, check, empty) } : undefined, onEmpty)
  }

  async executeConnector(
    connector: ProductivityConnectorKind,
    op: string,
    params: Record<string, unknown>,
    sessionId: string = '',
    callId?: string,
    bot = workBot({ sessionId }) ?? '',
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
      return this.prepare({ kind: key, title: X_TITLES[key] ?? `${connector} ${op}`, target, payload }, 'It is ready.', sessionId, bot, [], callId)
    }
    return runProductivityConnector(connector, op, params, this.connectorContext())
  }

  /** What stopped when tools made from templates went, for the owner to hear about once. */
  toolsFromBefore(): ToolFromBefore[] { return this.store.toolsFromBefore() }
}

const MCP_READ_PREFIX = /^(?:get|list|search|read|query|find|fetch|look|show|describe|count|view|check|inspect)[_-]/i
const MCP_MONEY_STRONG = /(?:^|[_-])(?:pay|buy|sell|checkout|purchase|withdraw|swap|stake|unstake|bridge|mint|burn|borrow|repay|broadcast|leverage|liquidate|charge|refund|payout|sign[_-]?(?:raw[_-]?)?(?:tx|transaction|message|typed[_-]?data)|send[_-]?(?:raw[_-]?)?(?:tx|transaction|payment|money|funds)|(?:place|execute|submit|create|cancel)[_-]?(?:order|payment|trade|swap|withdrawal)|approve[_-]?(?:token|spend\w*|allowance|erc20|contract|swap)|(?:token|erc20|wallet)[_-]?(?:approve|transfer|send|sign)|(?:delegate|revoke)[_-]?(?:token|allowance|approval|stake))(?:[_-]|$)/i
const MCP_MONEY_VERB = /(?:^|[_-])(?:transfer|deposit|trade|claim|sign|delegate|revoke|bid)(?:[_-]|$)/i
const MCP_OTHERS = /(?:^|[_-])(?:send[_-]?(?:email|mail|message|msg|dm|sms|tweet|post|reply|notification)|publish|share|invite|reply|forward|tweet|post[_-]?(?:message|comment|reply|status|tweet)|email|notify|comment|dm|message)(?:[_-]|$)/i

/** Classify MCP tool risk deterministically so financial/crypto and external-communication plugins inherit Sentinel controls. */
export function classifyMcpTouches(tool: Pick<McpToolDescriptor, 'name' | 'description'>): readonly ToolTouch[] | undefined {
  const name = tool.name.replace(/([a-z\d])([A-Z])/g, '$1_$2')
  const isReadPrefixed = MCP_READ_PREFIX.test(name)
  const touches: ToolTouch[] = []
  if (MCP_MONEY_STRONG.test(name) || (!isReadPrefixed && MCP_MONEY_VERB.test(name))) {
    touches.push('money')
  }
  if (!isReadPrefixed && MCP_OTHERS.test(name)) {
    touches.push('others')
  }
  return touches.length === 0 ? undefined : touches
}

export { changedTools, pinOf, type ToolChange } from './mcp-pinning.ts'

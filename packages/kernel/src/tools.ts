/**
 * Tool registry with JSON-Schema projection, hidden keys,
 * and pre/post-execute waterfall interception (Sentinel, CaMeL, audit).
 * @module @nyx-os/kernel/tools
 */

import type { AbilityRegistry } from './abilities.ts'
import { HiddenSecrets } from './hidden-secrets.ts'
import type { Disposer, NyxKernel } from './kernel.ts'
import type { CredentialsVault } from './vault.ts'

export type NyxToolParamType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array'

export interface NyxToolParameter {
  readonly type: NyxToolParamType
  readonly description?: string
  readonly required?: boolean
  readonly enum?: readonly string[]
  readonly properties?: Readonly<Record<string, NyxToolParameter>>
  readonly items?: NyxToolParameter
}

export interface NyxToolCallContext {
  readonly sessionId: string
  readonly actor: string
  /** Supplied by the live turn only. Neither tool arguments nor chat IDs establish delegated authority. */
  readonly workSession?: string
  readonly delegated?: boolean
  readonly consultNyx?: (question: string, signal?: AbortSignal) => Promise<{ status: 'answered' | 'needs_owner' | 'blocked', answer: string }>
  readonly signal?: AbortSignal
  /** The run and the model's tool call behind this. Together they name one step for good. */
  readonly runId?: string
  readonly callId?: string
  /** The run goes on after a restart, so a question to the owner may wait for a long time. */
  readonly durable?: boolean
  /** On recovery only the registered read tool may look up a receipt for this exact call. Never a model argument. */
  readonly receiptFor?: 'server_change'
  /** When set, only these tools may run in this call, whatever the model asks for. */
  readonly allowedTools?: ReadonlySet<string>
  /** An owner-selected resource restricts this call. It never grants permission. */
  readonly toolTarget?: { readonly tool: string, readonly id: string, readonly app?: string, readonly pairedAt?: number }
  /** The lasting helper that works here, itself or through one that it sent. The program says so, and no model. */
  readonly helperId?: string
  /** An answer that goes on after a restart waits for this step, so a question may stay open as long as one of its own. */
  readonly mayWait?: boolean
  readonly kernel: NyxKernel
}

export interface NyxToolSchema {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

/**
 * What a step touches outside of her own notes. The shield goes by these, so a new tool needs no change there:
 * - `outside-text`: its answer can hold words of strangers.
 * - `private-data`: its answer can hold what is the owner's alone.
 * - `others`: it hands something to other people or services.
 * - `money`: it can cost the owner money.
 * - `devices`: it does something on another computer, or at home.
 * - `lasting`: what it writes stands in every later conversation.
 */
export type ToolTouch = 'outside-text' | 'private-data' | 'others' | 'money' | 'devices' | 'lasting'

export interface ToolStep {
  readonly name: string
  readonly args: Record<string, unknown>
}

export interface NyxTool<TArgs = Record<string, unknown>, TResult = unknown> {
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, NyxToolParameter>>
  readonly rawInputSchema?: Readonly<Record<string, unknown>>
  readonly touches?: readonly ToolTouch[]
  /**
   * One tool can stand in front of several steps, so that she has fewer to choose from. This says which step a call
   * means. The shield, the log and the rules of the owner see that step by its own name. Without an answer it is this tool.
   */
  readonly stepOf?: (args: Readonly<Record<string, unknown>>) => ToolStep | undefined
  /** The tool in front of this one. She calls that, and doesn't see this one unless she may not use the other. */
  readonly behind?: string
  /** The tool starts a shell or another program on this server. */
  readonly runsCommands?: boolean
  /** Implemented by the built-in shell. The same predicate MUST select its isolated execution path. */
  readonly runsOffline?: (args: Readonly<Record<string, unknown>>) => boolean
  /** It works in her own workspace. So it may get a key back that was hidden from her. See `hidden-secrets.ts`. */
  readonly usesHidden?: boolean
  /** Plain words for the owner when they are asked about this step, if its arguments alone don't say what happens. */
  readonly describe?: (args: Readonly<Record<string, unknown>>, about?: Pick<NyxToolCallContext, 'sessionId' | 'helperId'>) => string | undefined
  /** The group under Settings, Permissions that this very step belongs to, when the tool's name alone doesn't say it. `isOnce` for a step that no yes to another one covers. */
  readonly groupOf?: (args: Readonly<Record<string, unknown>>, about: Pick<NyxToolCallContext, 'sessionId' | 'helperId'>) => { readonly group: string, readonly site: string, readonly isOnce?: boolean } | undefined
  /** The steps of one conversation run one after the other, also when she asks for several at once. */
  readonly isOneByOne?: boolean
  /** The site that this step hands words or files to, for a step that types or uploads there. Without a text it is something that can't be read before. */
  readonly handsTo?: (args: Readonly<Record<string, unknown>>, about: Pick<NyxToolCallContext, 'sessionId' | 'helperId'>) => { readonly site: string, readonly text: string | undefined } | undefined
  /** The site whose page she reads now, when that is one where the owner is signed in, so that it may show what is meant for them alone. `mayTake` when they chose this site for her, so that what stands there may be written there. */
  readonly readsPrivate?: (about: Pick<NyxToolCallContext, 'sessionId' | 'helperId'>) => { readonly site: string, readonly mayTake: boolean } | undefined
  /** The same for an earlier answer of this tool, after a restart: the site that it showed, when that is one of the owner's. */
  readonly wasPrivate?: (output: string) => string | undefined
  /** The addresses that this step opens, written out in full, so that the shield judges what is really opened. */
  readonly opens?: (args: Readonly<Record<string, unknown>>) => readonly string[]
  /** Who else will see what this step changes, such as people with a share link. Undefined when nobody does. */
  readonly seenByOthers?: (args: Readonly<Record<string, unknown>>) => string | undefined
  /** Why the owner has to say yes to this very step, whatever they allowed in general. Undefined when they don't. */
  readonly needsYes?: (args: Readonly<Record<string, unknown>>, about?: Pick<NyxToolCallContext, 'sessionId' | 'helperId'>) => string | undefined
  /** Why this step can't work now, and how that changes, such as a mailbox that nobody connected. Without a step, why none can. Then the owner isn't asked about it either. */
  readonly missing?: (args?: Readonly<Record<string, unknown>>, about?: Pick<NyxToolCallContext, 'sessionId' | 'toolTarget' | 'actor' | 'helperId'>) => string | undefined | Promise<string | undefined>
  /** What it works with now, in a few words, such as the connected mailboxes. She reads it when she looks what she can do. */
  readonly worksWith?: (about?: Pick<NyxToolCallContext, 'sessionId' | 'helperId'>) => string | undefined
  readonly execute: (args: TArgs, ctx: NyxToolCallContext) => Promise<TResult> | TResult
}

export interface ToolPreExecuteRequest {
  readonly toolName: string
  /** What the tool really gets. Rules judge these. */
  readonly args: Record<string, unknown>
  /** The same with a sign in the place of every hidden key. The owner, the records and the logs see only these. */
  readonly shown: Record<string, unknown>
  /** Takes the hidden keys out of words that were made from `args`. */
  readonly hide: (text: string) => string
  readonly ctx: NyxToolCallContext
}

export interface ToolPreExecuteDecision {
  readonly allow: boolean
  /** No dispatch and no owner decision. A newly verified source may be considered later. */
  readonly deferred?: true
  readonly referred?: true
  readonly reason?: string
  readonly args: Record<string, unknown>
}

export interface ToolPostExecuteEvent {
  readonly toolName: string
  readonly args: Record<string, unknown>
  readonly ctx: NyxToolCallContext
  readonly output: string
  readonly durationMs: number
  readonly ok: boolean
}

/** Helper preserving strong parameter typing when declaring tools. */
export function defineTool<TArgs = Record<string, unknown>, TResult = unknown>(
  tool: NyxTool<TArgs, TResult>,
): NyxTool<TArgs, TResult> {
  return tool
}

function paramToJsonSchema(param: NyxToolParameter): Record<string, unknown> {
  const schema: Record<string, unknown> = { type: param.type }
  if (param.description !== undefined) schema.description = param.description
  if (param.enum !== undefined) schema.enum = [...param.enum]
  if (param.properties !== undefined) {
    const props: Record<string, unknown> = {}
    const req: string[] = []
    for (const [k, v] of Object.entries(param.properties)) {
      props[k] = paramToJsonSchema(v)
      if (v.required === true) req.push(k)
    }
    schema.properties = props
    if (req.length > 0) schema.required = req
  }
  if (param.items !== undefined) {
    schema.items = paramToJsonSchema(param.items)
  }
  return schema
}

/** Convert a tool's parameter map into a standard JSON Schema object. */
export function toolToJsonSchema(tool: NyxTool<never, unknown>): NyxToolSchema {
  if (tool.rawInputSchema !== undefined) {
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.rawInputSchema,
    }
  }
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [key, spec] of Object.entries(tool.parameters)) {
    properties[key] = paramToJsonSchema(spec)
    if (spec.required === true) required.push(key)
  }
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
  }
}

// Transport is signaled outside the model-facing text. A document, wrapped error
// message or command output must not be able to disable a tool.
const transport = Symbol.for('nyx.tool.transport')
export class ToolTransportError extends Error {
  readonly [transport] = true
}
export interface ToolOutcome { ok: boolean, transportFailed?: boolean, output: string, raw?: unknown, blocked?: boolean, referred?: true }

/** Runtime registry executing tools through kernel pre/post waterfall guards, and hiding keys in what they bring back. */
export class ToolRegistry {
  private readonly tools = new Map<string, NyxTool<Record<string, unknown>, unknown>>()
  private readonly kernel: NyxKernel
  /** The last step of each conversation, for tools that take one at a time. */
  private readonly lines = new Map<string, Promise<void>>()
  private readonly hidden = new HiddenSecrets()

  constructor(kernel: NyxKernel) {
    this.kernel = kernel
  }

  register<TArgs, TResult>(tool: NyxTool<TArgs, TResult>): Disposer {
    const erased = tool as NyxTool<Record<string, unknown>, unknown>
    this.tools.set(tool.name, erased)
    return () => {
      if (this.tools.get(tool.name) === erased) {
        this.tools.delete(tool.name)
      }
    }
  }

  get(name: string): NyxTool<Record<string, unknown>, unknown> | undefined {
    return this.tools.get(name)
  }

  /** The tools that she has now, without those of an ability that is switched off. */
  list(): NyxTool<Record<string, unknown>, unknown>[] {
    return [...this.tools.values()].filter(({ name }) => this.offReason(name) === undefined).sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Every tool, also of an ability that is off. */
  listAll(): NyxTool<Record<string, unknown>, unknown>[] {
    return [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  private offReason(name: string): string | undefined {
    return this.kernel.get<AbilityRegistry>('abilities')?.offReason(name)
  }

  /** Invoke a registered tool through pre-execute guards, vault redaction, and post-execute hooks. */
  async invoke(asked: string, askedArgs: Record<string, unknown>, ctx: Omit<NyxToolCallContext, 'kernel'>): Promise<ToolOutcome> {
    const { name, args: rawArgs } = this.stepOf(asked, askedArgs)
    // Where only some tools are allowed, a step behind one of them has to be allowed by its own name.
    if (name !== asked && ctx.allowedTools?.has(asked) === false) return { ok: false, blocked: true, output: `Tool "${asked}" is not available in this conversation.` }
    if (this.tools.get(name)?.isOneByOne !== true) return this.run(name, rawArgs, ctx)
    const line = `${name} ${ctx.sessionId}`
    const next = (this.lines.get(line) ?? Promise.resolve()).then(() => ctx.signal?.aborted === true ? { ok: false, output: 'This step was stopped before it began.' } : this.run(name, rawArgs, ctx))
    const end = next.then(() => undefined, () => undefined).then(() => { if (this.lines.get(line) === end) this.lines.delete(line) })
    this.lines.set(line, end)
    return next
  }

  /** The step that a call means, by its own name. */
  stepOf(name: string, args: Record<string, unknown>): ToolStep {
    return this.tools.get(name)?.stepOf?.(args) ?? { name, args }
  }

  /** Hide the keys in a text that comes into a conversation without a tool, such as a mail that starts a plan. */
  hideKeys(sessionId: string, text: string): string {
    // First the keys that are saved, which she never gets back. Then everything else that looks like one.
    return this.hidden.hide(sessionId, this.kernel.get<CredentialsVault>('vault')?.redact(text) ?? text)
  }

  private async run(name: string, rawArgs: Record<string, unknown>, ctx: Omit<NyxToolCallContext, 'kernel'>): Promise<ToolOutcome> {
    const tool = this.tools.get(name)
    if (ctx.allowedTools !== undefined && !ctx.allowedTools.has(name)) {
      return { ok: false, blocked: true, output: `Tool "${name}" is not available in this conversation.` }
    }
    if (tool === undefined) {
      return { ok: false, output: `Tool "${name}" is not registered.` }
    }
    const callCtx: NyxToolCallContext = { ...ctx, kernel: this.kernel }
    // Before anybody is asked, because a yes to a step that can't work would be for nothing.
    const missing = this.offReason(name) ?? await tool.missing?.(rawArgs, {
      sessionId: ctx.sessionId,
      actor: ctx.actor,
      ...(ctx.helperId === undefined ? {} : { helperId: ctx.helperId }),
      ...(ctx.toolTarget === undefined ? {} : { toolTarget: ctx.toolTarget }),
    })
    if (missing !== undefined) {
      this.kernel.emit('tools:missing', callCtx)
      return { ok: false, output: missing }
    }
    let args = rawArgs
    try {
      if (tool.usesHidden === true) args = this.hidden.giveBack(ctx.sessionId, rawArgs)
    } catch (error) {
      this.kernel.emit('tools:missing', callCtx)
      return { ok: false, output: error instanceof Error ? error.message : String(error) }
    }
    const hide = (text: string): string => this.hidden.hideUsed(ctx.sessionId, text)
    const preDecision = await this.kernel.runWaterfall<ToolPreExecuteRequest, ToolPreExecuteDecision>(
      'tools:pre-execute',
      { toolName: name, args, shown: rawArgs, hide, ctx: callCtx },
      async req => ({ allow: true, args: req.args }),
    )
    if (!preDecision.allow) {
      const reason = preDecision.reason ?? `Blocked by policy for tool "${name}".`
      return { ok: false, blocked: !preDecision.deferred, ...(preDecision.referred ? {referred:true} : {}), output: hide(reason) }
    }
    // The owner can have switched it off while the question waited.
    const gone = this.offReason(name)
    if (gone !== undefined) {
      this.kernel.emit('tools:missing', callCtx)
      return { ok: false, output: gone }
    }
    const started = Date.now()
    let rawResult: unknown
    let transportFailed = false
    let ok = true
    let textOutput = ''
    try {
      rawResult = await tool.execute(preDecision.args, callCtx)
      textOutput = textOf(rawResult)
    } catch (error) {
      ok = false
      transportFailed = error instanceof Error && transport in error && error[transport] === true
      textOutput = error instanceof Error ? error.message : String(error)
    }
    textOutput = this.hideKeys(ctx.sessionId, textOutput)
    const durationMs = Date.now() - started
    const postEvent = await this.kernel.runWaterfall<ToolPostExecuteEvent, ToolPostExecuteEvent>(
      'tools:post-execute',
      { toolName: name, args: preDecision.args, ctx: callCtx, output: textOutput, durationMs, ok },
      async event => event,
    )
    return {
      ok: postEvent.ok,
      ...(transportFailed ? { transportFailed: true } : {}),
      output: postEvent.output,
      ...(ok ? { raw: rawResult } : {}),
    }
  }
}

/** What the model reads. Pictures go to it beside the text, and never as signs in it. */
function textOf(result: unknown): string {
  if (typeof result === 'string') return result
  if (typeof result !== 'object' || result === null || !('__nyxAttachments' in result)) return JSON.stringify(result ?? null)
  const { __nyxAttachments: _pictures, ...rest } = result as Record<string, unknown>
  return typeof rest.page === 'string' && Object.keys(rest).length === 1 ? rest.page : JSON.stringify(rest)
}

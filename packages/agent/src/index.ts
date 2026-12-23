/**
 * @nyx-os/agent — Autonomous ReAct agent runtime with parallel tool execution,
 * Declarative Model Role Matrix resolution, UCB1 bandit feedback, context compaction,
 * scheduled task runner, 12 sovereign core/browser weapons, and `subagent_delegate`.
 * @module @nyx-os/agent
 */

import {
  BaseNyxService,
  defineTool,
  type CredentialsVault,
  type Disposer,
  type NyxKernel,
  type SystemPromptRegistry,
  type ToolRegistry,
} from '@nyx-os/kernel'
import type { LlmMessage, LlmToolCall, NyxLlmService } from '@nyx-os/llm'
import type { NyxPulseService } from '@nyx-os/pulse'
import type { ModelRoleId, NyxRouterService } from '@nyx-os/router'
import {
  AgentSessionStore,
  compactMessagesForContext,
  type ScheduledTaskRecord,
  type SessionRecord,
  type StoredMessageRecord,
} from './session-store.ts'
import { createBrowserCdpTool } from './weapons/browser-cdp.ts'
import { createCoreWeapons } from './weapons/core-weapons.ts'

export {
  AgentSessionStore,
  TOOL_OUTPUT_PRUNE_CHARS,
  compactMessagesForContext,
  type ScheduledTaskRecord,
  type SessionRecord,
  type StoredMessageRecord,
} from './session-store.ts'
export { MinimalCdpClient, createBrowserCdpTool, executeBrowserCdpAction } from './weapons/browser-cdp.ts'
export { assertSafeExternalUrl, isBlockedPrivateIp } from './weapons/core-weapons.ts'

export type AgentChatEvent =
  | { readonly type: 'session'; readonly sessionId: string; readonly route: string; readonly role: ModelRoleId }
  | { readonly type: 'thinking-delta'; readonly delta: string }
  | { readonly type: 'text-delta'; readonly delta: string }
  | { readonly type: 'tool-start'; readonly call: LlmToolCall }
  | { readonly type: 'tool-end'; readonly call: LlmToolCall; readonly ok: boolean; readonly blocked?: boolean; readonly output: string }
  | { readonly type: 'done'; readonly sessionId: string; readonly text: string; readonly routeUsed: string; readonly steps: number }

export interface AgentChatRequest {
  readonly sessionId?: string
  readonly message: string
  readonly role?: ModelRoleId
  readonly routeOverride?: string
  readonly maxSteps?: number
  readonly actor?: string
  readonly signal?: AbortSignal
  readonly onEvent?: (event: AgentChatEvent) => void
}

export interface NyxAgentOptions {
  readonly dbPath?: string
  readonly workspaceRoot?: string
  readonly cdpUrl?: string
  readonly maxSteps?: number
  readonly schedulerIntervalMs?: number
  readonly registerTools?: boolean
}

export class NyxAgentService extends BaseNyxService {
  private readonly opts: NyxAgentOptions
  private readonly disposers: Disposer[] = []
  private storeInstance: AgentSessionStore | undefined
  private weaponDisposer: (() => void) | undefined
  private schedulerTimer: ReturnType<typeof setInterval> | undefined

  constructor(options: NyxAgentOptions = {}) {
    super('agent')
    this.opts = options
  }

  private get store(): AgentSessionStore {
    if (this.storeInstance === undefined) {
      throw new Error('NyxAgentService has not been started.')
    }
    return this.storeInstance
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.storeInstance = new AgentSessionStore(this.opts.dbPath ?? ':memory:')

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        const core = createCoreWeapons({
          workspaceRoot: this.opts.workspaceRoot ?? process.cwd(),
          getSessionStore: () => this.store,
          resolveVaultSecret: (name) => {
            const vault = this.kernelRef?.get<CredentialsVault>('vault')
            return vault !== undefined ? vault.resolve(name) : process.env[name]
          },
        })
        this.weaponDisposer = core.dispose
        for (const tool of core.tools) {
          this.disposers.push(tools.register(tool))
        }
        this.disposers.push(tools.register(createBrowserCdpTool(this.opts.cdpUrl)))
        this.disposers.push(tools.register(defineTool({
          name: 'subagent_delegate',
          description: 'Spawn an isolated specialized sub-agent run using a declarative cognitive role (architect, coder, researcher, vision-gui, companion, heartbeat-daemon, private-local).',
          parameters: {
            role: {
              type: 'string',
              required: true,
              enum: ['coordinator', 'architect', 'coder', 'researcher', 'vision-gui', 'companion', 'heartbeat-daemon', 'private-local'],
            },
            task: { type: 'string', required: true },
            maxSteps: { type: 'integer' },
          },
          execute: async (args, callCtx) => {
            const role = String(args.role ?? 'coder') as ModelRoleId
            const task = String(args.task ?? '')
            const result = await this.chat({
              sessionId: `${callCtx.sessionId}:sub:${role}:${Date.now()}`,
              role,
              message: task,
              maxSteps: Math.max(1, Math.min(12, Number(args.maxSteps ?? 6))),
              actor: `subagent:${role}`,
              ...(callCtx.signal === undefined ? {} : { signal: callCtx.signal }),
            })
            return { ok: true, role, routeUsed: result.routeUsed, steps: result.steps, reply: result.text }
          },
        })))
      }
    }

    const intervalMs = this.opts.schedulerIntervalMs ?? 30_000
    if (intervalMs > 0) {
      this.schedulerTimer = setInterval(() => {
        void this.runDueScheduledTasks()
      }, intervalMs)
      this.schedulerTimer.unref?.()
    }
  }

  override stop(): void {
    if (this.schedulerTimer !== undefined) {
      clearInterval(this.schedulerTimer)
      this.schedulerTimer = undefined
    }
    this.weaponDisposer?.()
    this.weaponDisposer = undefined
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.storeInstance?.close()
    this.storeInstance = undefined
    super.stop()
  }

  listSessions(limit?: number): SessionRecord[] { return this.store.listSessions(limit) }
  listMessages(sessionId: string, limit?: number): StoredMessageRecord[] { return this.store.listMessages(sessionId, limit) }
  deleteSession(sessionId: string): boolean { return this.store.deleteSession(sessionId) }
  listScheduledTasks(): ScheduledTaskRecord[] { return this.store.listScheduledTasks() }

  async runDueScheduledTasks(now: number = Date.now()): Promise<number> {
    const due = this.store.listDueTasks(now)
    let executed = 0
    for (const task of due) {
      try {
        const res = await this.chat({
          sessionId: task.sessionId,
          role: 'heartbeat-daemon',
          message: `[Scheduled Task ${task.id}] ${task.prompt}`,
          actor: 'scheduler',
          maxSteps: 6,
        })
        this.store.markTaskRun(task.id, 'ok', now)
        const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
        if (pulse !== undefined && res.text.trim().length > 0) {
          await pulse.notify({ title: `Scheduled task ${task.id}`, body: res.text.slice(0, 600), urgency: 'low', source: 'scheduler' })
        }
      } catch (error) {
        this.store.markTaskRun(task.id, `error: ${error instanceof Error ? error.message : String(error)}`, now)
      }
      executed += 1
    }
    return executed
  }

  private resolveRoute(role: ModelRoleId, routeOverride?: string): { route: string; fallbackRoute?: string } {
    if (routeOverride !== undefined && routeOverride.trim().length > 0) {
      return { route: routeOverride.trim() }
    }
    const router = this.kernelRef?.get<NyxRouterService>('router')
    if (router !== undefined) {
      const plan = router.resolveRolePlan(role)
      return { route: plan.primaryRoute, fallbackRoute: plan.fallbackRoute }
    }
    return { route: 'deepseek/deepseek-flash' }
  }

  private toLlmMessages(rows: readonly StoredMessageRecord[]): LlmMessage[] {
    return rows.map(row => ({
      role: row.role,
      content: row.content,
      ...(row.toolCalls.length > 0 ? { toolCalls: row.toolCalls } : {}),
      ...(row.toolCallId === undefined ? {} : { toolCallId: row.toolCallId }),
      ...(row.toolName === undefined ? {} : { toolName: row.toolName }),
      ...(row.thinking.length > 0 ? { thinking: row.thinking } : {}),
    }))
  }

  /** Execute one full autonomous ReAct conversation turn with streaming events and parallel tool calls. */
  async chat(req: AgentChatRequest): Promise<{
    sessionId: string
    text: string
    thinking: string
    routeUsed: string
    steps: number
  }> {
    const llm = this.kernel.require<NyxLlmService>('llm')
    const tools = this.kernelRef?.get<ToolRegistry>('tools')
    const prompts = this.kernelRef?.get<SystemPromptRegistry>('prompts')
    const router = this.kernelRef?.get<NyxRouterService>('router')

    const session = this.store.ensureSession({
      ...(req.sessionId === undefined ? {} : { id: req.sessionId }),
      title: req.message.slice(0, 60),
      ...(req.role === undefined ? {} : { role: req.role }),
      ...(req.routeOverride === undefined ? {} : { routeOverride: req.routeOverride }),
    })
    const role: ModelRoleId = req.role ?? session.role
    const { route, fallbackRoute } = this.resolveRoute(role, req.routeOverride ?? session.routeOverride)
    req.onEvent?.({ type: 'session', sessionId: session.id, route, role })

    this.store.appendMessage(session.id, { role: 'user', content: req.message })

    const maxSteps = Math.max(1, Math.min(24, req.maxSteps ?? this.opts.maxSteps ?? 12))
    const toolSchemas = tools !== undefined ? tools.toJsonSchemas() : []
    const assembledPrompt = prompts !== undefined ? prompts.assemble() : undefined
    const systemPrompt = assembledPrompt !== undefined
      ? [assembledPrompt.systemPrompt, assembledPrompt.runtimeContext].filter(Boolean).join('\n\n')
      : 'You are Nyx OS.'
    const actor = req.actor ?? 'owner'

    let steps = 0
    let finalText = ''
    let finalThinking = ''
    let routeUsed = route
    const startedAt = performance.now()

    try {
      while (steps < maxSteps) {
        steps += 1
        const history = this.toLlmMessages(this.store.listMessages(session.id, 300))
        const compacted = compactMessagesForContext(history)

        let turnText = ''
        let turnThinking = ''
        const toolCalls: LlmToolCall[] = []

        for await (const event of llm.stream({
          route,
          ...(fallbackRoute === undefined ? {} : { fallbackRoute }),
          messages: compacted,
          systemPrompt,
          ...(toolSchemas.length > 0 ? { tools: toolSchemas } : {}),
          purpose: role === 'heartbeat-daemon' ? 'auxiliary' : 'interactive',
          sessionId: session.id,
          ...(req.signal === undefined ? {} : { signal: req.signal }),
        })) {
          if (event.type === 'text-delta') {
            turnText += event.delta
            req.onEvent?.({ type: 'text-delta', delta: event.delta })
          } else if (event.type === 'thinking-delta') {
            turnThinking += event.delta
            req.onEvent?.({ type: 'thinking-delta', delta: event.delta })
          } else if (event.type === 'tool-call') {
            toolCalls.push(event.call)
          } else if (event.type === 'done') {
            routeUsed = event.routeUsed
          }
        }

        finalText = turnText
        finalThinking += turnThinking

        this.store.appendMessage(session.id, {
          role: 'assistant',
          content: turnText,
          ...(turnThinking.length > 0 ? { thinking: turnThinking } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          routeUsed,
        })

        if (toolCalls.length === 0 || tools === undefined) {
          break
        }

        await Promise.all(toolCalls.map(async (call) => {
          req.onEvent?.({ type: 'tool-start', call })
          const res = await tools.invoke(call.name, call.arguments, {
            sessionId: session.id,
            actor,
            ...(req.signal === undefined ? {} : { signal: req.signal }),
          })
          req.onEvent?.({
            type: 'tool-end',
            call,
            ok: res.ok,
            ...(res.blocked === true ? { blocked: true } : {}),
            output: res.output,
          })
          this.store.appendMessage(session.id, {
            role: 'tool',
            toolCallId: call.id,
            toolName: call.name,
            content: res.output,
          })
        }))
      }

      router?.recordFeedback(routeUsed, 0.9, Math.round(performance.now() - startedAt))
      req.onEvent?.({ type: 'done', sessionId: session.id, text: finalText, routeUsed, steps })
      return { sessionId: session.id, text: finalText, thinking: finalThinking, routeUsed, steps }
    } catch (error) {
      router?.recordFeedback(routeUsed, 0.1, Math.round(performance.now() - startedAt))
      throw error
    }
  }
}

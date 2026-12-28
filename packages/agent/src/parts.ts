/**
 * What the parts of the agent share: her stores, her workspace, and the way to the services around her. The service
 * fills this when it starts, so that no part has to know the service.
 * @module @nyx-os/agent/parts
 */

import { AbilityRegistry, type CredentialsVault, type NyxKernel, type NyxService, type SettingsStore, type SystemPromptRegistry, type ToolRegistry } from '@nyx-os/kernel'
import type { NyxLlmService, ReasoningEffort } from '@nyx-os/llm'
import type { NyxMemoryService } from '@nyx-os/memory'
import type { NyxPulseService } from '@nyx-os/pulse'
import type { ModelRoleId, NyxRouterService } from '@nyx-os/router'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import type { Workspace } from '@nyx-os/workspace'
import type { LibraryStore } from './library.ts'
import type { MailSource } from './mail-match.ts'
import { isTimeZone } from './owner-time.ts'
import type { ReceivedFiles } from './received-files.ts'
import type { RunStore } from './runs.ts'
import type { AgentSessionStore } from './session-store.ts'
import type { SkillStore } from './skills.ts'
import type { SourceBook } from './sources.ts'
import type { TeammateStore } from './teammates.ts'
import { FoundTools } from './tool-router.ts'
import type { NyxAgentOptions } from './types.ts'

export interface Route {
  readonly route: string
  readonly fallbackRoute?: string
  readonly mayDispatch?: () => boolean
  /** How hard it thinks. It stays the same for the whole turn. */
  readonly effort?: ReasoningEffort
}

export class AgentParts {
  readonly kernel: NyxKernel
  readonly options: NyxAgentOptions
  readonly store: AgentSessionStore
  readonly runs: RunStore
  readonly teammates: TeammateStore
  readonly skills: SkillStore
  readonly library: LibraryStore
  readonly sources: SourceBook
  readonly received: ReceivedFiles | undefined
  readonly workspace: Workspace
  readonly foundTools: FoundTools
  /** What she can do. Where nobody provides one, she has her own list, and everything in it is on. */
  readonly abilities: AbilityRegistry
  /** Nyx shuts down. What goes on after the start writes nothing more. */
  isStopping = false

  constructor(all: Pick<AgentParts, 'kernel' | 'options' | 'store' | 'runs' | 'teammates' | 'skills' | 'library' | 'sources' | 'received' | 'workspace'>) {
    this.kernel = all.kernel
    this.options = all.options
    this.store = all.store
    this.runs = all.runs
    this.teammates = all.teammates
    this.skills = all.skills
    this.library = all.library
    this.sources = all.sources
    this.received = all.received
    this.workspace = all.workspace
    this.foundTools = new FoundTools(id => all.store.listMessages(id, 100).flatMap(({ toolCalls }) => toolCalls.map(({ name }) => name)))
    this.abilities = all.kernel.get<AbilityRegistry>('abilities') ?? new AbilityRegistry()
  }

  // Each of these may be missing, for example in a test. She does without it then.
  get memory(): NyxMemoryService | undefined { return this.kernel.get<NyxMemoryService>('memory') }
  get sentinel(): NyxSentinelService | undefined { return this.kernel.get<NyxSentinelService>('sentinel') }
  get router(): NyxRouterService | undefined { return this.kernel.get<NyxRouterService>('router') }
  get pulse(): NyxPulseService | undefined { return this.kernel.get<NyxPulseService>('pulse') }
  get settings(): SettingsStore | undefined { return this.kernel.get<SettingsStore>('settings') }
  get vault(): CredentialsVault | undefined { return this.kernel.get<CredentialsVault>('vault') }
  get tools(): ToolRegistry | undefined { return this.kernel.get<ToolRegistry>('tools') }
  get prompts(): SystemPromptRegistry | undefined { return this.kernel.get<SystemPromptRegistry>('prompts') }
  get mail(): MailSource | undefined { return this.abilities.isOn('mail') ? this.kernel.get<MailSource & NyxService>('forge') : undefined }
  get llm(): NyxLlmService { return this.kernel.require<NyxLlmService>('llm') }

  /** Take keys out of a text that comes from elsewhere without a tool, such as a mail or a file. */
  hideKeys(sessionId: string, text: string): string {
    return this.tools?.hideKeys(sessionId, text) ?? text
  }

  secret(name: string): string | undefined {
    const { vault } = this
    return vault !== undefined ? vault.resolve(name) : process.env[name]
  }

  /** Which model does this kind of work, and which one steps in. */
  routeFor(role: ModelRoleId, chosen?: string): Route {
    if (chosen !== undefined && chosen.trim() !== '') return { route: chosen.trim() }
    const plan = this.router?.resolveRolePlan(role)
    return plan === undefined ? { route: 'deepseek/deepseek-flash' } : { route: plan.primaryRoute, fallbackRoute: plan.fallbackRoute }
  }

  /** The time zone of the owner's device. Until one is known, the one of the quiet hours. */
  ownerTimeZone(): string {
    const known = this.settings?.get('timeZone')
    return isTimeZone(known) ? known : this.pulse?.quietHours.timeZone ?? 'UTC'
  }
}

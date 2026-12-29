/**
 * All tools that the agent brings along itself.
 * @module @nyx-os/agent/weapons
 */

import { createBrowserTool, type HerBrowser } from '@nyx-os/browser'
import { MACHINE_CHATS, type Disposer, type NyxTool, type ToolRegistry } from '@nyx-os/kernel'
import type { AbsentTool } from '../abilities.ts'
import type { Helpers } from '../helpers.ts'
import type { LiveRuns } from '../live-runs.ts'
import { createLearningTool, ownWords } from '../learning.ts'
import type { WebSlots } from '../own-abilities.ts'
import { ownerTime } from '../owner-time.ts'
import type { AgentParts } from '../parts.ts'
import { createReceivedFilesTool } from '../received-files.ts'
import type { TeammateRecord, UpsertTeammateInput } from '../teammates.ts'
import { PLAN_START } from '../turn/marks.ts'
import { createContextTool } from './context-tool.ts'
import { createCoreWeapons } from './core-weapons.ts'
import { createFindTools } from './find-tools.ts'
import { createHelperTools } from './helper-tools.ts'
import { createLibraryTools } from './library-tools.ts'
import { NO_SERVER_CARE, createServerCareTools } from './server-care.ts'
import { createSkillTools } from './skill-tools.ts'
import { createVaultInfoTool } from './vault-tool.ts'

export interface OwnToolsContext {
  readonly helpers: Helpers
  readonly live: LiveRuns
  readonly browser: HerBrowser
  readonly browserFor: (id: string) => HerBrowser
  readonly personalVault: () => import('@nyx-os/kernel').PersonalVault
  readonly bindBrowser: (id: string, via: string) => Promise<void>
  readonly wasOwnersSite: (host: string, path: string) => boolean
  readonly startPlan: (id: string) => boolean
  readonly deleteHelper: (id: string) => boolean
  readonly saveHelper: (input: UpsertTeammateInput) => TeammateRecord
  readonly shareSecret: () => string
  readonly addressForOthers: () => string | undefined
  readonly noteLibraryChange: (id: string) => void
  readonly web: WebSlots
}

/** Add them all. What comes back takes them away again. */
export function createOwnTools(parts: AgentParts, registry: ToolRegistry, ctx: OwnToolsContext): Disposer[] {
  const { library, received, store, workspace } = parts
  const ownerTimeZone = (): string => parts.ownerTimeZone()
  const sentinel = () => parts.sentinel
  const socketPath = parts.secret('NYX_SERVER_CARE_SOCKET') ?? ''
  const serverCare = createServerCareTools({ socketPath, sentinel, ownerTimeZone })
  // Only the setup for a server names this door. On other computers she has no such tools, and knows why.
  const absent: AbsentTool[] = socketPath === '' ? serverCare.map(tool => ({ tool, needs: NO_SERVER_CARE })) : []
  const tools: NyxTool<never>[] = [
    ...(parts.memory === undefined ? [] : [learningTool(parts)]),
    ...(received === undefined ? [] : [createReceivedFilesTool(() => received, async (folder, name, content) => workspace.save(folder, name, content))]),
    ...createCoreWeapons({
      workspace,
      getSessionStore: () => store,
      ownerTimeZone,
      startPlan: ctx.startPlan,
      hasMail: () => parts.mail?.accounts.list().some(account => account.hasMail) ?? false,
      web: ctx.web,
      sources: parts.sources,
    }),
    ...(socketPath === '' ? [] : serverCare),
    createBrowserTool(ctx.browser, {
      browserFor: ctx.browserFor,
      wasOwnersSite: ctx.wasOwnersSite,
      bindProxy: async (id, via, call) => {
        const sentinel = parts.sentinel
        if (!sentinel) throw new Error('A proxy change needs an owner confirmation.')
        const name = id === '' ? 'Nyx' : parts.teammates.get(id)?.name
        if (!name) throw new Error('Unknown Bot.')
        const status = await sentinel.askOwner({
          sessionId: call.sessionId, toolName: 'browser:network:once',
          reason: `Use the saved proxy "${via}" for the browser of ${name}?`,
          detail: 'This closes its open windows. The proxy operator can see connection destinations. No other Bot changes.',
          ...(call.runId && call.callId ? { runId: call.runId, callId: call.callId, durable: call.durable === true } : {}),
        }, call.signal)
        if (status !== 'approved') return 'No change. The owner did not approve that browser route.'
        call.signal?.throwIfAborted()
        await ctx.bindBrowser(id, via)
        return `The browser of ${name} will use ${via} the next time it opens. Other routes are unchanged.`
      },
      handOver: async ({ url, reason, sessionId, runId, callId, durable, signal }) => {
        if (parts.sentinel === undefined) throw new Error('Nobody can be asked here.')
        return await parts.sentinel.askOwner({ sessionId, toolName: 'browser:hand_over', reason, detail: url, waitMs: 20 * 60_000, ...(runId === undefined || callId === undefined ? {} : { runId, callId, durable: durable === true }) }, signal) === 'approved'
      },
    }),
    createVaultInfoTool(ctx.personalVault, ctx.browserFor),
    ...createHelperTools(parts, ctx.helpers, (...about) => ctx.live.steer(...about), ctx.saveHelper, ctx.deleteHelper),
    ...createSkillTools(parts.skills),
    ...createFindTools(parts, registry, absent),
    createContextTool(parts),
    ...createLibraryTools({
      library,
      secret: ctx.shareSecret,
      address: ctx.addressForOthers,
      showTime: at => ownerTime(at, ownerTimeZone()),
      workspace: () => workspace,
      changed: ctx.noteLibraryChange,
    }),
  ] as NyxTool<never>[]
  return tools.map(tool => registry.register(tool))
}

function learningTool(parts: AgentParts): NyxTool {
  const { store } = parts
  return createLearningTool({
    learned: () => { const { memory } = parts; if (memory === undefined) throw new Error('Memory is unavailable.'); return memory.learned },
    wordsOf: sessionId => store.getSession(sessionId)?.audience === 'private' && !MACHINE_CHATS.test(sessionId)
      ? store.listMessages(sessionId, 200).filter(message => message.role === 'user' && !message.content.startsWith(PLAN_START)).map(message => ownWords(message.content))
      : [],
    answersOf: (sessionId, kind, helper) => store.getSession(sessionId)?.audience !== 'private' ? [] :
      store.listMessages(sessionId, 100).filter(message => message.role === 'tool' && message.toolName !== 'memory_learn'
        && message.helperId === helper && message.toolFailure === (kind === 'mistake' ? 'failed' : 'blocked')).map(message => message.content),
    hasOutsideText: sessionId => parts.sentinel?.hasOutsideText(sessionId) ?? false,
    isInTheirWords: (sessionId, sentence) => parts.sentinel?.isOwnersOwn(sessionId, sentence) ?? false,
  })
}

/**
 * @nyx-os/missions — Projects: jobs with several steps that go on in the background, each step with its proof.
 * @module @nyx-os/missions
 */

import {
  BaseNyxService,
  offerAbility,
  defineTool,
  type AbilityRegistry,
  type Disposer,
  type NyxKernel,
  type NyxService,
  type SystemPromptRegistry,
  type ToolRegistry,
} from '@nyx-os/kernel'
import type { NyxPulseService } from '@nyx-os/pulse'
import { MissionError, MissionStore } from './store.ts'
import type {
  CreateMissionInput,
  MissionRecord,
  MissionStatus,
  MissionStepStatus,
  UpdateMissionStepInput,
} from './types.ts'

export type * from './types.ts'
export { MissionError, MissionStore } from './store.ts'

const ACTIVE_MISSIONS_CONTEXT_ORDER = 140
/** So often a step may fail for a passing reason, such as no connection, before the owner hears about it. */
const MAX_STEP_FAILURES = 3

export type MissionStepExecutor = (ctx: {
  readonly mission: MissionRecord
  readonly stepIndex: number
  readonly stepTitle: string
  readonly verification?: string
  /** Ends when the owner gives the mission up. */
  readonly signal: AbortSignal
}) => Promise<{ readonly status: 'verified' | 'blocked' | 'retry'; readonly evidence: string; /** What came out of the whole mission, for the owner. */ readonly summary?: string }>

export interface NyxMissionsOptions {
  readonly dbPath?: string
  readonly registerTools?: boolean
  readonly injectContext?: boolean
  readonly autopilotIntervalMs?: number
}

export class NyxMissionsService extends BaseNyxService {
  private readonly opts: NyxMissionsOptions
  private readonly disposers: Disposer[] = []
  private storeInstance: MissionStore | undefined
  private stepExecutor: MissionStepExecutor | undefined
  private autopilotTimer: ReturnType<typeof setInterval> | undefined
  private autopilotInFlight = false
  /** The step that runs now. */
  private working: { readonly missionId: string, readonly controller: AbortController } | undefined
  /** How often a step failed for a passing reason. */
  private readonly failures = new Map<string, number>()

  constructor(options: NyxMissionsOptions = {}) {
    super('missions')
    this.opts = options
  }

  /** Attach an autonomous step execution callback (wired to `NyxAgentService.chat` in CLI). */
  setStepExecutor(fn: MissionStepExecutor | undefined): void {
    this.stepExecutor = fn
  }

  private get store(): MissionStore {
    if (this.storeInstance === undefined) {
      throw new MissionError('NyxMissionsService has not been started.', 'MISSION_UNINITIALIZED')
    }
    return this.storeInstance
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.storeInstance = new MissionStore(this.opts.dbPath ?? ':memory:')

    this.disposers.push(offerAbility(kernel, { id: 'projects', order: 85, name: 'Long jobs', about: 'Works on a job with several steps in the background, and proves each one.', tools: /^mission_/, words: /\b(?:projects?|missions?|background|long job)\b|项目|后台/ }))
    if (this.opts.injectContext !== false) {
      const prompts = kernel.get<SystemPromptRegistry>('prompts')
      if (prompts !== undefined) {
        this.disposers.push(prompts.registerContext({
          name: 'nyx:active-missions',
          order: ACTIVE_MISSIONS_CONTEXT_ORDER,
          render: () => this.renderActiveContext(),
        }))
      }
    }

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'mission_create',
            description: 'Start a job with several steps that goes on in the background, also after this conversation. You do its steps there one by one, so don\'t start them here. At the end the owner is told by itself, so plan no step for that. For something that you can finish now, just do it. For a set time there is schedule_manage.',
            parameters: {
              title: { type: 'string', required: true, description: 'A few words.' },
              objective: { type: 'string', required: true, description: 'What is there or true when it is done.' },
              priority: { type: 'integer', description: 'From 1 (can wait) to 5 (first). 3 without it.' },
              steps: {
                type: 'array',
                required: true,
                description: 'In their order. A step sees what the ones before it brought, but not this chat.',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string', required: true },
                    verification: { type: 'string', description: 'How to see that it is done.' },
                  },
                },
              },
            },
            execute: args => this.createMission({
              title: String(args.title ?? ''),
              objective: String(args.objective ?? ''),
              ...(typeof args.priority === 'number' ? { priority: args.priority } : {}),
              steps: Array.isArray(args.steps)
                ? args.steps.map((raw) => {
                  const step = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
                  return {
                    title: String(step.title ?? ''),
                    ...(typeof step.verification === 'string' ? { verification: step.verification } : {}),
                  }
                })
                : [],
            }),
          })),
          tools.register(defineTool({
            name: 'mission_step_update',
            description: 'Note how far a step of a mission is, with the proof that it is done. In the background that happens by itself, so this is for a step that you did in a chat.',
            parameters: {
              missionId: { type: 'string', required: true },
              stepIndex: { type: 'integer', required: true, description: 'The first step is 0.' },
              status: { type: 'string', required: true, enum: ['pending', 'in_progress', 'verified', 'blocked'] },
              evidence: { type: 'string', description: 'What shows it: the output of a command, an address, a file.' },
            },
            execute: args => this.updateStep({
              missionId: String(args.missionId ?? ''),
              stepIndex: Number(args.stepIndex ?? 0),
              status: args.status as MissionStepStatus,
              ...(typeof args.evidence === 'string' ? { evidence: args.evidence } : {}),
            }),
          })),
          tools.register(defineTool({
            name: 'mission_escalate_blocker',
            description: 'Say that a mission can\'t go on, and tell the owner what is needed.',
            parameters: {
              missionId: { type: 'string', required: true },
              reason: { type: 'string', required: true },
            },
            execute: async args => this.escalateBlocker({
              missionId: String(args.missionId ?? ''),
              reason: String(args.reason ?? ''),
            }),
          })),
          tools.register(defineTool({
            name: 'mission_complete',
            description: 'Finish a mission after all its steps are proven, and tell the owner the result. The last step in the background does it by itself.',
            parameters: {
              missionId: { type: 'string', required: true },
              summary: { type: 'string', required: true },
              force: { type: 'boolean', description: 'Finish it although steps are open, because the owner wants that.' },
            },
            execute: async args => this.completeMission({
              missionId: String(args.missionId ?? ''),
              summary: String(args.summary ?? ''),
              ...(typeof args.force === 'boolean' ? { force: args.force } : {}),
            }),
          })),
          tools.register(defineTool({
            name: 'mission_list',
            description: 'List missions, how far their steps are, and what one is stuck on.',
            parameters: {
              status: { type: 'string', enum: ['active', 'blocked', 'paused', 'completed', 'failed'] },
            },
            execute: args => ({
              missions: this.listMissions(typeof args.status === 'string' ? args.status as MissionStatus : undefined),
            }),
          })),
          tools.register(defineTool({
            name: 'mission_answer',
            description: 'Go on with a mission that is stuck, after the owner said what it needs, or drop a mission that they no longer want.',
            parameters: {
              missionId: { type: 'string', required: true },
              answer: { type: 'string', description: 'What the owner said, for the steps that follow.' },
              drop: { type: 'boolean', description: 'True to give the mission up.' },
            },
            execute: args => args.drop === true
              ? this.dropMission(String(args.missionId))
              : this.resumeMission(String(args.missionId), typeof args.answer === 'string' ? args.answer : ''),
          })),
          tools.register(defineTool({
            name: 'mission_autopilot_step',
            description: 'Work on the next open step of a mission now, and wait for it. Without this the background does it within a minute or so.',
            parameters: {
              missionId: { type: 'string', description: 'Without it, the most important one.' },
            },
            execute: async args => this.runAutopilotStep(
              typeof args.missionId === 'string' && args.missionId.trim().length > 0 ? args.missionId.trim() : undefined,
            ),
          })),
        )
      }
    }

    const intervalMs = this.opts.autopilotIntervalMs ?? 0
    if (intervalMs > 0) {
      this.autopilotTimer = setInterval(() => { void this.workOn() }, intervalMs)
      this.autopilotTimer.unref?.()
    }
  }

  /** Do the open steps one after the other, without a pause between them. What failed waits for the next round. */
  private async workOn(): Promise<void> {
    try {
      while (this.autopilotTimer !== undefined && ['verified', 'completed', 'blocked', 'no_longer_active'].includes((await this.runAutopilotStep()).outcome ?? '')) { /* The next one. */ }
    } catch { /* The next round tries again. */ }
  }

  /** A new or changed job begins now, not at the next round. */
  private beginSoon(): void {
    if (this.autopilotTimer !== undefined) setTimeout(() => { void this.workOn() }, 50).unref()
  }

  override stop(): void {
    if (this.autopilotTimer !== undefined) {
      clearInterval(this.autopilotTimer)
      this.autopilotTimer = undefined
    }
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.storeInstance?.close()
    this.storeInstance = undefined
    super.stop()
  }

  async runAutopilotStep(missionId?: string): Promise<{
    executed: boolean
    mission?: MissionRecord
    stepIndex?: number
    outcome?: string
  }> {
    if (this.stepExecutor === undefined) {
      return { executed: false, outcome: 'no_step_executor_configured' }
    }
    if (this.kernelRef?.get<AbilityRegistry>('abilities')?.isOn('projects') === false) {
      return { executed: false, outcome: 'switched_off' }
    }
    if (this.autopilotInFlight) {
      return { executed: false, outcome: 'autopilot_busy' }
    }
    this.autopilotInFlight = true
    try {
      const candidates = missionId !== undefined
        ? (() => {
          const m = this.store.getMission(missionId)
          return m !== undefined && m.status === 'active' ? [m] : []
        })()
        : this.store.listMissions('active').sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt)
      const mission = candidates[0]
      if (mission === undefined) {
        return { executed: false, outcome: 'no_active_mission' }
      }
      const nextStep = mission.steps.find(s => s.status !== 'verified')
      if (nextStep === undefined) {
        const done = await this.completeMission({
          missionId: mission.id,
          summary: `All ${mission.steps.length} steps are done.`,
        })
        return { executed: true, mission: done, outcome: 'completed' }
      }
      this.store.updateStep({
        missionId: mission.id,
        stepIndex: nextStep.stepIndex,
        status: 'in_progress',
        evidence: 'autopilot executing step',
      })
      const controller = new AbortController()
      this.working = { missionId: mission.id, controller }
      const result = await this.stepExecutor({
        mission,
        stepIndex: nextStep.stepIndex,
        stepTitle: nextStep.title,
        ...(nextStep.verification === undefined ? {} : { verification: nextStep.verification }),
        signal: controller.signal,
      })
      // Nyx stopped meanwhile. The step is still open, so it starts again later.
      if (this.storeInstance === undefined) return { executed: false, outcome: 'stopped' }
      const now = this.store.getMission(mission.id)
      if (now === undefined || now.status !== 'active') {
        return { executed: true, ...(now === undefined ? {} : { mission: now }), stepIndex: nextStep.stepIndex, outcome: 'no_longer_active' }
      }
      const failureKey = `${mission.id}:${nextStep.stepIndex}`
      const failures = result.status === 'retry' ? (this.failures.get(failureKey) ?? 0) + 1 : 0
      if (failures > 0 && failures < MAX_STEP_FAILURES) {
        this.failures.set(failureKey, failures)
        const waiting = this.store.updateStep({ missionId: mission.id, stepIndex: nextStep.stepIndex, status: 'pending', evidence: result.evidence })
        return { executed: true, mission: waiting, stepIndex: nextStep.stepIndex, outcome: 'retry' }
      }
      this.failures.delete(failureKey)
      if (result.status === 'verified') {
        const updated = this.store.updateStep({
          missionId: mission.id,
          stepIndex: nextStep.stepIndex,
          status: 'verified',
          evidence: result.evidence,
        })
        const allVerified = updated.steps.every(s => s.status === 'verified')
        if (allVerified) {
          const completed = await this.completeMission({
            missionId: mission.id,
            summary: (result.summary ?? result.evidence).slice(0, 600),
          })
          return { executed: true, mission: completed, stepIndex: nextStep.stepIndex, outcome: 'completed' }
        }
        return { executed: true, mission: updated, stepIndex: nextStep.stepIndex, outcome: 'verified' }
      }
      this.store.updateStep({
        missionId: mission.id,
        stepIndex: nextStep.stepIndex,
        status: 'blocked',
        evidence: result.evidence,
      })
      const blocked = await this.escalateBlocker({ missionId: mission.id, reason: result.evidence })
      return { executed: true, mission: blocked, stepIndex: nextStep.stepIndex, outcome: 'blocked' }
    } finally {
      this.working = undefined
      this.autopilotInFlight = false
    }
  }

  createMission(input: CreateMissionInput): MissionRecord {
    const mission = this.store.createMission(input)
    this.beginSoon()
    return mission
  }

  updateStep(input: UpdateMissionStepInput): MissionRecord {
    return this.store.updateStep(input)
  }

  pauseMission(missionId: string): MissionRecord {
    return this.store.setStatus(missionId, 'paused')
  }

  async escalateBlocker(input: { readonly missionId: string; readonly reason: string }): Promise<MissionRecord> {
    const mission = this.store.markBlocked(input.missionId, input.reason)
    const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
    if (pulse !== undefined) {
      await pulse.notify({
        title: `Stuck: ${mission.title}`,
        body: input.reason,
        urgency: 'high',
        source: 'missions',
        tags: ['mission', 'blocked'],
      })
    }
    return mission
  }

  async completeMission(input: { readonly missionId: string; readonly summary: string; readonly force?: boolean }): Promise<MissionRecord> {
    const mission = this.store.completeMission(input.missionId, input.summary, input.force ?? false)
    const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
    if (pulse !== undefined) {
      await pulse.notify({
        title: `Done: ${mission.title}`,
        body: input.summary,
        urgency: 'normal',
        source: 'missions',
        tags: ['mission', 'completed'],
      })
    }
    return mission
  }

  resumeMission(missionId: string, answer: string = ''): MissionRecord {
    const mission = this.store.resume(missionId, answer)
    this.beginSoon()
    return mission
  }

  dropMission(missionId: string): MissionRecord {
    const dropped = this.store.setStatus(missionId, 'failed')
    if (this.working?.missionId === missionId) this.working.controller.abort(new Error('Stopped by the owner.'))
    return dropped
  }

  getMission(missionId: string): MissionRecord | undefined {
    return this.store.getMission(missionId)
  }

  listMissions(status?: MissionStatus): MissionRecord[] {
    return this.store.listMissions(status)
  }

  /** What earlier versions noted after a mistake. */
  oldLessons(): { id: string, rule: string, wentWrong: string, fits: string }[] { return this.store.oldLessons() }

  renderActiveContext(): string {
    const open = this.store.listMissions().filter(m => m.status === 'active' || m.status === 'blocked').slice(0, 5)
    if (open.length === 0) return ''
    const isFromOutside = (id: string): boolean => this.kernelRef?.get<NyxService & { isFromOutside?(id: string): boolean }>('sentinel')?.isFromOutside?.(id) === true
    const lines = open.map((mission) => {
      if (isFromOutside(mission.id)) return `- [${mission.id}] (${mission.status}): see mission_list for what it is about`
      const done = mission.steps.filter(s => s.status === 'verified').length
      const nextStep = mission.steps.find(s => s.status !== 'verified')
      const nextText = nextStep !== undefined ? `next: #${nextStep.stepIndex} ${nextStep.title}` : 'all steps verified'
      const blocker = mission.status === 'blocked' && mission.blockerReason ? ` [BLOCKED: ${mission.blockerReason}]` : ''
      return `- [${mission.id}] (${mission.status}, P${mission.priority}, ${done}/${mission.steps.length}) ${mission.title} — ${nextText}${blocker}`
    })
    return `## Projects under way\n${lines.join('\n')}`
  }
}

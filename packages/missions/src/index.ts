/**
 * @nyx-os/missions — Persistent autonomous multi-stage mission engine with
 * verifiable step evidence, Reflexion failure-to-rule playbooks, and Pulse escalations.
 * @module @nyx-os/missions
 */

import {
  BaseNyxService,
  defineTool,
  type Disposer,
  type NyxKernel,
  type SystemPromptRegistry,
  type ToolRegistry,
} from '@nyx-os/kernel'
import type { NyxPulseService } from '@nyx-os/pulse'
import { MissionError, MissionStore } from './store.ts'
import type {
  CreateMissionInput,
  MissionLessonHit,
  MissionRecord,
  MissionReflectionInput,
  MissionReflectionRecord,
  MissionStatus,
  MissionStepStatus,
  UpdateMissionStepInput,
} from './types.ts'

export type * from './types.ts'
export { MissionError, MissionStore } from './store.ts'

const ACTIVE_MISSIONS_CONTEXT_ORDER = 140

export type MissionStepExecutor = (ctx: {
  readonly mission: MissionRecord
  readonly stepIndex: number
  readonly stepTitle: string
  readonly verification?: string
  readonly lessons?: readonly string[]
}) => Promise<{ readonly status: 'verified' | 'blocked'; readonly evidence: string }>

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
            description: 'Create a persistent multi-stage autonomous mission with ordered verifiable steps.',
            parameters: {
              title: { type: 'string', required: true, description: 'Concise mission title.' },
              objective: { type: 'string', required: true, description: 'Concrete end-state objective.' },
              priority: { type: 'integer', description: 'Priority from 1 (low) to 5 (critical). Defaults to 3.' },
              steps: {
                type: 'array',
                required: true,
                description: 'Ordered execution steps.',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string', required: true },
                    verification: { type: 'string' },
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
            description: 'Advance a mission step status (`pending`, `in_progress`, `verified`, or `blocked`) and record verification evidence.',
            parameters: {
              missionId: { type: 'string', required: true },
              stepIndex: { type: 'integer', required: true },
              status: { type: 'string', required: true, enum: ['pending', 'in_progress', 'verified', 'blocked'] },
              evidence: { type: 'string', description: 'Command output, URL, commit hash, or test summary.' },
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
            description: 'Mark a mission as blocked and escalate immediately to the owner via Proactive Pulse.',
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
            description: 'Complete a mission once all steps are verified and deliver a completion summary to the owner.',
            parameters: {
              missionId: { type: 'string', required: true },
              summary: { type: 'string', required: true },
              force: { type: 'boolean', description: 'Force completion even if steps remain unverified.' },
            },
            execute: async args => this.completeMission({
              missionId: String(args.missionId ?? ''),
              summary: String(args.summary ?? ''),
              ...(typeof args.force === 'boolean' ? { force: args.force } : {}),
            }),
          })),
          tools.register(defineTool({
            name: 'mission_list',
            description: 'List autonomous missions optionally filtered by status.',
            parameters: {
              status: { type: 'string', enum: ['active', 'blocked', 'paused', 'completed', 'failed'] },
            },
            execute: args => ({
              missions: this.listMissions(typeof args.status === 'string' ? args.status as MissionStatus : undefined),
            }),
          })),
          tools.register(defineTool({
            name: 'mission_reflect',
            description: 'Distill a mission failure, outage, or blocker into a reusable Reflexion preventive rule.',
            parameters: {
              missionId: { type: 'string' },
              triggerPattern: { type: 'string', required: true },
              failureSummary: { type: 'string', required: true },
              rootCause: { type: 'string', required: true },
              preventiveRule: { type: 'string', required: true },
            },
            execute: args => this.recordReflection({
              ...(typeof args.missionId === 'string' && args.missionId.trim().length > 0 ? { missionId: args.missionId } : {}),
              triggerPattern: String(args.triggerPattern ?? ''),
              failureSummary: String(args.failureSummary ?? ''),
              rootCause: String(args.rootCause ?? ''),
              preventiveRule: String(args.preventiveRule ?? ''),
            }),
          })),
          tools.register(defineTool({
            name: 'mission_lessons',
            description: 'Semantically recall past Reflexion failure-to-rule lessons relevant to a task or mission.',
            parameters: {
              query: { type: 'string', required: true },
              limit: { type: 'integer' },
            },
            execute: args => ({
              lessons: this.recallReflections(String(args.query ?? ''), typeof args.limit === 'number' ? args.limit : 5),
            }),
          })),
          tools.register(defineTool({
            name: 'mission_autopilot_step',
            description: 'Execute the next unverified step of an active autonomous mission using the wired step executor and auto-complete or escalate blockers.',
            parameters: {
              missionId: { type: 'string' },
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
      this.autopilotTimer = setInterval(() => {
        void this.runAutopilotStep()
      }, intervalMs)
      this.autopilotTimer.unref?.()
    }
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
          summary: `Autopilot verified all ${mission.steps.length} step(s).`,
        })
        return { executed: true, mission: done, outcome: 'completed' }
      }
      const lessons = this.store
        .recallReflections(`${mission.title} ${nextStep.title}`, 3)
        .filter(hit => hit.score >= 0.15)
        .map(hit => hit.reflection.preventiveRule)
      this.store.updateStep({
        missionId: mission.id,
        stepIndex: nextStep.stepIndex,
        status: 'in_progress',
        evidence: 'autopilot executing step',
      })
      const result = await this.stepExecutor({
        mission,
        stepIndex: nextStep.stepIndex,
        stepTitle: nextStep.title,
        ...(nextStep.verification === undefined ? {} : { verification: nextStep.verification }),
        ...(lessons.length > 0 ? { lessons } : {}),
      })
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
            summary: `Autopilot verified all ${mission.steps.length} step(s). Final evidence: ${result.evidence.slice(0, 400)}`,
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
      this.autopilotInFlight = false
    }
  }

  createMission(input: CreateMissionInput): MissionRecord {
    return this.store.createMission(input)
  }

  updateStep(input: UpdateMissionStepInput): MissionRecord {
    return this.store.updateStep(input)
  }

  pauseMission(missionId: string): MissionRecord {
    return this.store.setStatus(missionId, 'paused')
  }

  resumeMission(missionId: string): MissionRecord {
    return this.store.setStatus(missionId, 'active')
  }

  async escalateBlocker(input: { readonly missionId: string; readonly reason: string }): Promise<MissionRecord> {
    const mission = this.store.markBlocked(input.missionId, input.reason)
    const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
    if (pulse !== undefined) {
      await pulse.notify({
        title: `Mission blocked: ${mission.title}`,
        body: `Mission \`${mission.id}\` requires your input:\n\n${input.reason}`,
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
        title: `Mission completed: ${mission.title}`,
        body: input.summary,
        urgency: 'normal',
        source: 'missions',
        tags: ['mission', 'completed'],
      })
    }
    return mission
  }

  getMission(missionId: string): MissionRecord | undefined {
    return this.store.getMission(missionId)
  }

  listMissions(status?: MissionStatus): MissionRecord[] {
    return this.store.listMissions(status)
  }

  recordReflection(input: MissionReflectionInput): MissionReflectionRecord {
    return this.store.recordReflection(input)
  }

  recallReflections(query: string, limit: number = 5): MissionLessonHit[] {
    return this.store.recallReflections(query, limit)
  }

  listReflections(limit: number = 20): MissionReflectionRecord[] {
    return this.store.listReflections(limit)
  }

  renderActiveContext(): string {
    const open = this.store.listMissions().filter(m => m.status === 'active' || m.status === 'blocked').slice(0, 5)
    if (open.length === 0) return ''
    const lines = open.map((mission) => {
      const done = mission.steps.filter(s => s.status === 'verified').length
      const nextStep = mission.steps.find(s => s.status !== 'verified')
      const nextText = nextStep !== undefined ? `next: #${nextStep.stepIndex} ${nextStep.title}` : 'all steps verified'
      const blocker = mission.status === 'blocked' && mission.blockerReason ? ` [BLOCKED: ${mission.blockerReason}]` : ''
      return `- [${mission.id}] (${mission.status}, P${mission.priority}, ${done}/${mission.steps.length}) ${mission.title} — ${nextText}${blocker}`
    })
    const queryText = open.map(m => `${m.title} ${m.objective}`).join(' ')
    const matchingLessons = this.store.recallReflections(queryText, 3).filter(hit => hit.score >= 0.22)
    const parts = [`## Active autonomous missions\n${lines.join('\n')}`]
    if (matchingLessons.length > 0) {
      const ruleLines = matchingLessons.map(hit => `- [${hit.reflection.id}] ${hit.reflection.preventiveRule}`)
      parts.push(`### Reflexion preventive rules (learned from past failures)\n${ruleLines.join('\n')}`)
    }
    return parts.join('\n\n')
  }
}

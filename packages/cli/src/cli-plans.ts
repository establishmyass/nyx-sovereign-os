/**
 * Wires official subscription CLI backends (`claude-plan`, `codex-plan`, `antigravity-plan`)
 * into `NyxLlmService` with zero duplicate login and zero-friction local auto-detection.
 *
 * - Inside an isolated container/walled workspace (`workspace.isSeparate()`):
 *   reuses the exact `_agent_{claude,codex,antigravity}` sign-in managed by `NyxCodingService`.
 * - On a local machine without an isolated container (`!workspace.isSeparate()`):
 *   automatically detects already-signed-in official CLIs (`claude`, `codex`, `agy`) under
 *   `env.HOME` / `env.PATH`, or explicit `NYX_{CLAUDE,CODEX,AGY}_CLI` overrides, and spawns
 *   them cleanly through `workspace.startProgram(...)`.
 *
 * @module @nyx-os/cli/cli-plans
 */

import { accessSync, constants, existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { cliPlanCommand } from '@nyx-os/adapters'
import type { NyxCodingService } from '@nyx-os/coding'
import type { Disposer, NyxKernel } from '@nyx-os/kernel'
import {
  createCliPlanDriver,
  type CliPlanDriverHandle,
  type CliPlanInvocation,
  type CliPlanProcess,
  type CliPlanVendor,
  type NyxLlmService,
} from '@nyx-os/llm'
import type { Workspace } from '@nyx-os/workspace'

interface PlanSpec {
  readonly vendor: CliPlanVendor
  readonly providerId: 'claude-plan' | 'codex-plan' | 'antigravity-plan'
  readonly overrideEnv: 'NYX_CLAUDE_CLI' | 'NYX_CODEX_CLI' | 'NYX_AGY_CLI'
  readonly binaries: readonly string[]
  readonly credPaths: readonly string[]
}

const PLAN_SPECS: readonly PlanSpec[] = [
  {
    vendor: 'claude',
    providerId: 'claude-plan',
    overrideEnv: 'NYX_CLAUDE_CLI',
    binaries: ['claude'],
    credPaths: ['.claude/.credentials.json', '.claude.json'],
  },
  {
    vendor: 'codex',
    providerId: 'codex-plan',
    overrideEnv: 'NYX_CODEX_CLI',
    binaries: ['codex'],
    credPaths: ['.codex/auth.json'],
  },
  {
    vendor: 'antigravity',
    providerId: 'antigravity-plan',
    overrideEnv: 'NYX_AGY_CLI',
    binaries: ['agy', 'antigravity'],
    credPaths: ['.config/antigravity', '.antigravity'],
  },
]

function hasExecutableOnPath(names: readonly string[], pathEnv: string | undefined): boolean {
  if (!pathEnv) return false
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    for (const name of names) {
      try {
        accessSync(join(dir, name), constants.X_OK)
        return true
      } catch { /* not in this PATH entry */ }
    }
  }
  return false
}

function hasLocalLogin(
  spec: PlanSpec,
  env: Readonly<Record<string, string | undefined>>,
  override: string,
): boolean {
  if (env.NYX_DISABLE_LOCAL_CLI_PLANS === '1') return false
  const home = env.HOME?.trim()
  if (!home) return false
  if (override.length === 0 && !hasExecutableOnPath(spec.binaries, env.PATH)) return false
  return spec.credPaths.some(rel => existsSync(join(home, rel)))
}

export interface CliPlansOptions {
  readonly kernel: NyxKernel
  readonly llm: NyxLlmService
  readonly coding: NyxCodingService
  readonly workspace: Workspace
  readonly env: Readonly<Record<string, string | undefined>>
}

/**
 * Mount live subscription CLI driver registration on `llm` and react to sign-in/sign-out events.
 * Returns a disposer that shuts down all warm CLI processes cleanly.
 */
export function wireSubscriptionCliPlans(options: CliPlansOptions): Disposer {
  const { kernel, llm, coding, workspace, env } = options
  const active = new Map<string, { readonly mode: 'isolated' | 'local'; readonly handle: CliPlanDriverHandle }>()

  const removeOne = (providerId: string): void => {
    const prev = active.get(providerId)
    if (prev === undefined) return
    active.delete(providerId)
    prev.handle.close()
    llm.removeDriver(providerId)
  }

  const sync = (): void => {
    const separate = workspace.isSeparate()
    for (const spec of PLAN_SPECS) {
      const override = env[spec.overrideEnv]?.trim() ?? ''
      const isolatedReady = separate && coding.isSignedIn(spec.vendor)
      const localReady = !separate && (
        (override.length > 0 && (coding.isSignedIn(spec.vendor) || env.NYX_LOCAL_CLI_PLANS === '1'))
        || hasLocalLogin(spec, env, override)
      )
      const desiredMode: 'isolated' | 'local' | undefined = isolatedReady
        ? 'isolated'
        : localReady
          ? 'local'
          : undefined

      const current = active.get(spec.providerId)
      if (desiredMode === undefined) {
        removeOne(spec.providerId)
        continue
      }
      if (current !== undefined && current.mode === desiredMode) {
        continue
      }
      removeOne(spec.providerId)

      const handle = createCliPlanDriver({
        vendor: spec.vendor,
        providerId: spec.providerId,
        onSignedOut: () => {
          if (desiredMode === 'isolated') coding.markSignedOut(spec.vendor)
        },
        launch: async (invocation: CliPlanInvocation): Promise<CliPlanProcess> => {
          const call = cliPlanCommand(spec.vendor, invocation, {
            ...(override.length > 0 ? { binaryOverride: override } : {}),
            preferSystemBinary: desiredMode === 'local',
          })
          if (desiredMode === 'isolated') {
            return coding.launchPlanCli(spec.vendor, call)
          }
          const localOverrides: Record<string, string> = {}
          if (env.HOME) localOverrides.HOME = env.HOME
          if (env.PATH) localOverrides.PATH = env.PATH
          return workspace.startProgram({
            ...call,
            env: { ...localOverrides, ...call.env },
            name: `_plan_${spec.vendor}`,
            folder: workspace.root,
          })
        },
      })
      active.set(spec.providerId, { mode: desiredMode, handle })
      llm.setDriver(spec.providerId, handle.driver)
    }
  }

  sync()
  const offCoding = kernel.on('coding:changed', () => { sync() })
  return () => {
    offCoding()
    for (const providerId of active.keys()) removeOne(providerId)
  }
}

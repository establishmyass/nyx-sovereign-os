/**
 * @nyx-os/computer — A hand on a whole computer, for apps that have no other way in. It has no driver of its own. Until
 * one is connected, she has no tool for it and the app shows nothing.
 * @module @nyx-os/computer
 */

import { BaseNyxService, Slot, answered, offerAbility, type AbilityRegistry, type CredentialsVault, type Disposer, type NyxKernel, type ToolRegistry } from '@nyx-os/kernel'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { COMPUTER_SLOT, type ComputerDriver, type ComputerTarget } from '@nyx-os/slots'
import { ComputerGuard } from './guard.ts'
import { createComputerTools } from './tools.ts'

export { ComputerGuard, type GuardNews, type OpenComputer } from './guard.ts'

const HAND_OVER_MS = 1_800_000
const TO_ANSWER_MS = 60_000
const ABILITY = 'computer-use'

export class NyxComputerService extends BaseNyxService {
  private readonly slot = new Slot<ComputerDriver>({ id: COMPUTER_SLOT, secret: name => this.kernelRef?.get<CredentialsVault>('vault')?.resolve(name) })
  /** Her tool and the owner's switch, as long as there is a driver. */
  private offered: Disposer[] = []
  private readonly leave: Disposer[] = []
  /** What the computers are called, as they said last. */
  private readonly names = new Map<string, string>()
  /** What is open, by the target. */
  private readonly open = new Map<string, ComputerGuard>()
  /** The ones that somebody opens right now. */
  private readonly opening = new Set<string>()
  /** Goes up when everything has to end, so that what opens too late ends too. */
  private turn = 0

  constructor() { super('computer') }

  /** Connect a driver. With the first one, she gets the tool, and the owner the switch for it. */
  connect(driver: ComputerDriver): Disposer {
    const kernel = this.kernelRef
    if (kernel === undefined) throw new Error('Nyx is not running.')
    const isFirst = this.slot.makers.length === 0
    const takeOut = this.slot.fill(driver)
    if (isFirst) {
      this.offered.push(offerAbility(kernel, {
        id: ABILITY, order: 93, name: 'Computer use', startsOff: true, about: 'Sees and uses the apps on a computer that you connected, for as long as you allow, while you can take over at any time.',
        tools: /^computer$/, words: /\b(?:my (?:computer|laptop|desktop|mac|pc)|screen|app on)\b|电脑|桌面/i, slots: [this.slot],
      }))
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) this.offered.push(...createComputerTools(this).map(tool => tools.register(tool)))
    }
    return () => {
      takeOut()
      if (this.slot.makers.length > 0) return
      this.takeAway()
      void this.closeAll()
    }
  }
  private takeAway(): void { while (this.offered.length > 0) this.offered.pop()?.() }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    // What the owner switches off, stops.
    this.leave.push(
      // The question to the owner names a computer as they know it, also when she never listed them.
      kernel.on('computer:changed', () => { void this.connected().catch(() => undefined) }),
      kernel.on('abilities:changed', () => { if (this.open.size + this.opening.size > 0 && kernel.get<AbilityRegistry>('abilities')?.isOn(ABILITY) === false) void this.closeAll() }),
      // Whoever stops her answer wants her hands off the computer too.
      kernel.on<{ readonly sessionId: string, readonly status: string }>('agent:run', ({ sessionId, status }) => { if (status === 'stopped') void this.close(sessionId) }),
    )
  }
  private changed(target: string): void { this.kernelRef?.emit('computer:changed', { target }) }
  /** The owner stopped her, here or at the computer itself. So what she was doing in that chat ends as well. */
  private stopped(sessionId: string): void { this.kernelRef?.emit('computer:stopped', { sessionId }) }

  override async stop(): Promise<void> {
    await this.closeAll()
    for (const leave of this.leave.splice(0)) leave()
    this.takeAway()
    await super.stop()
  }

  private get driver(): ComputerDriver {
    const driver = this.slot.ready[0]
    if (driver === undefined) throw new Error('No computer is connected that she could use.')
    return driver
  }
  missing(): string | undefined { const [driver] = this.slot.ready; return driver === undefined ? 'No computer is connected that she could use.' : driver.missing?.() }

  async targets(): Promise<{ readonly id: string, readonly name: string, readonly apps: readonly string[], readonly missing?: string }[]> {
    const { driver } = this
    const limit = AbortSignal.timeout(TO_ANSWER_MS)
    const found = await answered(driver.targets(), limit)
    for (const { id, name } of found) this.names.set(id, name)
    return Promise.all(found.map(async ({ id, name, missing }) => missing === undefined ? { id, name, apps: await answered(driver.apps(id), limit) } : { id, name, apps: [], missing }))
  }

  /** The ones that are there now, also those that still need something of the owner. */
  async connected(): Promise<readonly ComputerTarget[]> {
    const [driver] = this.slot.ready
    const found = driver === undefined ? [] : await answered(driver.targets(), AbortSignal.timeout(TO_ANSWER_MS))
    for (const { id, name } of found) this.names.set(id, name)
    return found
  }

  nameOf(targetId: string): string { return this.names.get(targetId) ?? targetId }

  /** The names for the question to the owner. What the driver doesn't know can't be allowed. */
  async check(targetId: string, apps: readonly string[]): Promise<ComputerTarget> {
    const { driver } = this
    const limit = AbortSignal.timeout(TO_ANSWER_MS)
    const target = (await answered(driver.targets(), limit)).find(({ id }) => id === targetId)
    if (target === undefined) throw new Error(`There is no computer "${targetId}" that answers now. See op: list.`)
    if (target.missing !== undefined) throw new Error(`${target.name}: ${target.missing}`)
    const known = await answered(driver.apps(targetId), limit)
    const unknown = apps.filter(app => !known.includes(app))
    if (apps.length === 0 || unknown.length > 0) throw new Error(apps.length === 0 ? 'Name the apps that you need.' : `${target.name} has no app called ${unknown.join(', ')}. See op: list.`)
    return target
  }

  /** Begin. The shield asked the owner before this, with the same names. */
  async begin(targetId: string, apps: readonly string[], minutes: number, sessionId: string): Promise<ComputerGuard> {
    const target = await this.check(targetId, apps)
    const before = this.open.get(targetId)
    // One that a chat left open isn't lost for the others until its time is over.
    if (this.opening.has(targetId) || (before !== undefined && before.about.sessionId !== sessionId && !before.isIdle)) throw new Error(`${target.name} is in use in another chat.`)
    this.opening.add(targetId)
    const { turn, driver } = this
    try {
      // One chat has one computer at a time, so that no step can end up on another one.
      await Promise.all(this.list().filter(({ about }) => about.target.id === targetId || about.sessionId === sessionId).map(async guard => guard.close()))
      const until = Date.now() + minutes * 60_000
      const session = await answered(driver.open({ target: targetId, apps, until }), AbortSignal.timeout(TO_ANSWER_MS), (late) => { void late.close().catch(() => undefined) })
      let isOver = false
      let mine: ComputerGuard | undefined
      const guard = mine = new ComputerGuard(session, { target, apps, until, sessionId }, (news) => {
        if (news === 'stopped') { this.stopped(sessionId); return }
        if (news === 'over') { isOver = true; if (mine !== undefined && this.open.get(targetId) === mine) this.open.delete(targetId) }
        this.changed(targetId)
      })
      if (turn !== this.turn) { await guard.close(); throw new Error('It was stopped before it was open.') }
      // The owner can be faster at the computer itself.
      if (isOver) throw new Error('The owner stopped it at the computer, or it is gone.')
      this.open.set(targetId, guard)
      this.changed(targetId)
      return guard
    } finally { this.opening.delete(targetId) }
  }

  /** The one that this chat has open. */
  of(sessionId: string): ComputerGuard {
    const guard = [...this.open.values()].find(({ about }) => about.sessionId === sessionId)
    if (guard === undefined) throw new Error('No computer is open in this chat. Begin with op: open.')
    return guard
  }
  peek(sessionId: string): ComputerGuard | undefined { return [...this.open.values()].find(({ about }) => about.sessionId === sessionId) }
  list(): readonly ComputerGuard[] { return [...this.open.values()] }

  /** The owner takes mouse and keyboard, or gives them back. */
  async takeOver(targetId: string, isTheirs: boolean): Promise<void> {
    const guard = this.open.get(targetId)
    if (guard === undefined) throw new Error('This computer isn\'t open.')
    await guard.give(isTheirs ? 'owner' : 'her')
  }

  /** The owner stops her there: the session, and the answer that uses it. */
  async stopAt(targetId: string): Promise<boolean> {
    const guard = this.open.get(targetId)
    if (guard === undefined) return false
    this.stopped(guard.about.sessionId)
    await guard.close()
    return true
  }

  /** Give the owner something to do there, and wait until they are done. Without their yes it stays with them. */
  async handOver(sessionId: string, reason: string, signal?: AbortSignal): Promise<boolean> {
    const guard = this.of(sessionId)
    const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
    if (sentinel === undefined) throw new Error('Nobody can ask the owner right now.')
    await guard.give('owner')
    const isDone = await sentinel.askOwner({ sessionId, toolName: 'computer:hand_over', reason: `She needs you at ${guard.about.target.name}. ${reason.replace(/\s+/g, ' ').slice(0, 500)}`, detail: 'Mouse and keyboard are yours. Say yes when you are done, and she goes on from there.', waitMs: HAND_OVER_MS }, signal) === 'approved'
    if (isDone) await guard.give('her')
    return isDone
  }

  /** What the owner sees of an open one. */
  status(targetId: string): { readonly sessionId: string, readonly apps: readonly string[], readonly until: number, readonly isWithOwner: boolean } | undefined {
    const guard = this.open.get(targetId)
    return guard === undefined ? undefined : { sessionId: guard.about.sessionId, apps: guard.about.apps, until: guard.about.until, isWithOwner: guard.isWithOwner }
  }

  async close(sessionId: string): Promise<void> {
    await this.peek(sessionId)?.close()
  }
  async closeAll(): Promise<void> {
    this.turn += 1
    await Promise.all(this.list().map(async guard => guard.close()))
  }
}

export {
  LocalCompanionController,
  type CompanionAction,
  type CompanionControlState,
  type CompanionOs,
  type CompanionSessionSnapshot,
  type DesktopAXElement,
  type OverlayAnnotation,
} from './companion-daemon.ts'

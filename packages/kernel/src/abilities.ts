/**
 * What she can do, sorted into abilities such as mail, the browser or plans. The package that brings one says here how
 * it is called, which tools belong to it, and whether it is there from the start. The core asks only this list, and
 * knows none of them by name.
 *
 * An ability that is switched off is gone for her: she doesn't see its tools and can't use them. She only knows that it
 * exists, so that she can tell the owner about it when it would help.
 * @module @nyx-os/kernel/abilities
 */

import type { Disposer, NyxKernel } from './kernel.ts'
import type { SettingsStore } from './settings.ts'
import type { OwnersKey, Slot, SlotMaker } from './slots.ts'

export interface Ability {
  readonly id: string
  /** Where it stands in every list. */
  readonly order: number
  readonly name: string
  /** What it is good for, in one sentence that she and the owner both read. */
  readonly about: string
  /** The names of its tools. */
  readonly tools?: RegExp
  /** Words in a message that say that she will need it. They only spare her a step: what they miss, she looks up. */
  readonly words?: RegExp
  /** What is in it right now, such as the names of the plugins, for the one line about it that she always sees. */
  readonly now?: () => string
  /** Off until the owner wants it, because most people never need it. */
  readonly startsOff?: boolean
  /** The owner has connected something for it. That says as much as switching it on. */
  readonly isInUse?: () => boolean
  /** She can't be without it, so it has no switch. */
  readonly isFixed?: boolean
  readonly slots?: readonly Slot[]
  /** What else the owner can give for it. */
  readonly keys?: readonly OwnersKey[]
}

const SETTING = 'abilities'
/** Set once, when this version first saw what the owner had been using. */
const SEEN = 'abilitiesSeen'

export class AbilityRegistry {
  private readonly all: Ability[] = []
  private readonly settings: SettingsStore | undefined
  private readonly kernel: NyxKernel | undefined

  constructor(settings?: SettingsStore, kernel?: NyxKernel) {
    this.settings = settings
    this.kernel = kernel
  }

  add(ability: Ability): Disposer {
    if (this.all.some(item => item.id === ability.id)) throw new Error(`There is an ability "${ability.id}" already.`)
    this.all.push(ability)
    return () => { const at = this.all.indexOf(ability); if (at >= 0) this.all.splice(at, 1) }
  }

  list(): Ability[] {
    return this.all.toSorted((a, b) => a.order - b.order)
  }

  private get choices(): Readonly<Record<string, unknown>> {
    const saved = this.settings?.get(SETTING)
    return typeof saved === 'object' && saved !== null ? saved as Record<string, unknown> : {}
  }

  isOn(id: string): boolean {
    const ability = this.all.find(item => item.id === id)
    if (ability === undefined || ability.isFixed === true) return true
    const chosen = Object.hasOwn(this.choices, id) ? this.choices[id] : undefined
    return typeof chosen === 'boolean' ? chosen : ability.startsOff !== true || ability.isInUse?.() === true
  }

  /** Only the owner calls this, in the app or in the setup. */
  turn(id: string, isOn: boolean): void {
    const ability = this.all.find(item => item.id === id)
    if (ability === undefined) throw new Error(`There is no ability "${id}".`)
    if (ability.isFixed === true) throw new Error(`${ability.name} can't be switched off.`)
    this.settings?.set(SETTING, { ...this.choices, [id]: isOn })
    this.kernel?.emit('abilities:changed', { id, isOn })
  }

  /**
   * Look once whether the owner used what now starts off. An update must not take anything away.
   * @param wasUsed whether a tool with one of these names ever ran
   */
  keepWhatWasUsed(wasUsed: (tools: RegExp) => boolean): void {
    if (this.settings?.get(SEEN) === true) return
    // After a damaged file nobody knows what the owner had switched off, so what starts off stays off.
    if (this.settings?.wasBroken !== true) for (const { id, startsOff, tools } of this.all) {
      if (startsOff === true && tools !== undefined && !Object.hasOwn(this.choices, id) && wasUsed(tools)) this.turn(id, true)
    }
    this.settings?.set(SEEN, true)
  }

  ofTool(toolName: string): Ability | undefined {
    return this.all.find(({ tools }) => tools?.test(toolName) === true)
  }

  /** Why a tool can't be used, when its ability is off. */
  offReason(toolName: string): string | undefined {
    const ability = this.ofTool(toolName)
    return ability === undefined || this.isOn(ability.id) ? undefined : `"${ability.name}" is switched off. ${HOW_TO_SWITCH}`
  }

  slot<M extends SlotMaker>(id: string): Slot<M> | undefined {
    return this.all.flatMap(({ slots = [] }) => slots).find(slot => slot.id === id) as Slot<M> | undefined
  }

  /** Everything that the owner can give her, for all abilities. */
  keys(): OwnersKey[] {
    return this.list().flatMap(({ keys = [], slots = [] }) => [...keys, ...slots.flatMap(slot => slot.makers.flatMap(({ needs }) => needs === undefined ? [] : [needs]))])
  }
}

/** Say what a package brings. Where nobody keeps a list, such as in a test, that changes nothing. */
export const offerAbility = (kernel: NyxKernel, ability: Ability): Disposer => kernel.get<AbilityRegistry>('abilities')?.add(ability) ?? (() => undefined)

export const HOW_TO_SWITCH = 'The owner can switch it on in the app under Settings, What she can do.'

/** The order of the makers in a slot that the owner chose. */
export function readSlotOrder(settings: SettingsStore | undefined, slotId: string): readonly string[] {
  const saved = settings?.get('slotOrder')
  const order = typeof saved === 'object' && saved !== null && Object.hasOwn(saved, slotId) ? (saved as Record<string, unknown>)[slotId] : undefined
  return Array.isArray(order) ? order.filter((id): id is string => typeof id === 'string') : []
}

export function putFirst(settings: SettingsStore, slotId: string, makerId: string): void {
  const saved = settings.get('slotOrder')
  settings.set('slotOrder', { ...(typeof saved === 'object' && saved !== null ? saved : {}), [slotId]: [makerId, ...readSlotOrder(settings, slotId).filter(id => id !== makerId)] })
}

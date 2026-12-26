/**
 * The slot for a hand on a whole computer: a desktop in a container, or the owner's own Mac or PC. The driver is a
 * program on that machine. It sees and presses. What it may see and press, for how long, and who holds the mouse is
 * decided before it is asked, by the guard in `@nyx-os/computer`.
 * @module @nyx-os/slots/computer
 */

import type { SlotMaker } from '@nyx-os/kernel'

export const COMPUTER_SLOT = 'computer'

export interface ComputerTarget {
  readonly id: string
  /** As the owner knows it, such as "Work laptop". */
  readonly name: string
}

/** Something on the screen that can be pressed or filled. */
export interface ScreenThing {
  readonly id: string
  /** Such as "button" or "text field". */
  readonly kind: string
  /** What stands on it. */
  readonly name: string
  readonly value?: string
  /** A password or a code belongs here. Only the owner writes into it. */
  readonly takesSecret?: boolean
}

export interface Screen {
  /** Another one as soon as anything on the screen has changed that could matter for a press. */
  readonly state: string
  /** The app that stands in front, by the name that the driver gives in `apps`. */
  readonly app: string
  readonly title: string
  readonly things: readonly ScreenThing[]
  readonly picture?: { readonly mimeType: string, readonly bytes: Buffer }
}

/** Where on the screen: a thing by its id, or a point in the picture. */
export type Spot = { readonly thing: string } | { readonly x: number, readonly y: number }

export type ComputerAct =
  | { readonly do: 'press', readonly at: Spot, readonly button?: 'left' | 'right', readonly times?: 1 | 2 }
  | { readonly do: 'type', readonly at?: Spot, readonly text: string }
  | { readonly do: 'keys', readonly keys: string }
  | { readonly do: 'scroll', readonly at?: Spot, readonly by: number }
  | { readonly do: 'drag', readonly at: Spot, readonly to: Spot }
  | { readonly do: 'open', readonly app: string }

/**
 * What came of a step, as far as the driver can tell. "It was sent" is no result:
 * - `done`: the screen shows it.
 * - `partly`: some of it, such as half of a text.
 * - `unclear`: nothing tells whether it worked.
 * - `nothing`: nothing happened, though something should have.
 * - `refused`: the machine didn't let it through.
 */
export type ActResult = 'done' | 'partly' | 'unclear' | 'nothing' | 'refused'

export interface ComputerSession {
  look(options: { readonly withPicture: boolean }, signal: AbortSignal): Promise<Screen>
  /** Do one step, but only while the screen is still in this state. */
  act(act: ComputerAct, state: string, signal: AbortSignal): Promise<{ readonly result: ActResult, readonly note?: string }>
  /** Who holds mouse and keyboard. While the owner does, nothing of hers gets through, whatever arrives late. */
  give(to: 'her' | 'owner'): Promise<void>
  /** Keep a film of the screen, or stop. A driver without it leaves this out. */
  film?(isOn: boolean): Promise<void>
  close(): Promise<void>
}

export interface ComputerDriver extends SlotMaker {
  /** The machines that answer now. */
  targets(): Promise<readonly ComputerTarget[]>
  /** The apps on it that can be named, for the question to the owner. */
  apps(target: string): Promise<readonly string[]>
  /** The driver itself ends at this time too, also when nobody tells it to. */
  open(about: { readonly target: string, readonly apps: readonly string[], readonly until: number }): Promise<ComputerSession>
}

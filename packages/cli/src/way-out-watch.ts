/**
 * Tells the owner when a proxy is gone, because what belongs to it stands still, and when it is back. It also tries, as
 * the owner's own proof, whether this program could get out without the router.
 * @module @nyx-os/cli/way-out-watch
 */

import { connect } from 'node:net'
import { askRouter, type Disposer, type WayOut } from '@nyx-os/kernel'

interface Health { readonly works: boolean, readonly words?: string }
interface Status { readonly ready: boolean, readonly problem?: string, readonly proxies: readonly { readonly name: string, readonly health?: Health }[] }
export type Tell = (title: string, body: string, urgency: 'normal' | 'high') => void

/** An address on the internet that answers everybody. Nothing is said to it. */
const OUTSIDE = { host: '1.1.1.1', port: 443 }

export const getsPast = (goal: { readonly host: string, readonly port: number } = OUTSIDE): Promise<boolean> => new Promise((resolve) => {
  const line = connect({ ...goal, timeout: 4000 })
  const end = (isOpen: boolean): void => { line.destroy(); resolve(isOpen) }
  line.once('connect', () => { end(true) })
  line.once('timeout', () => { end(false) })
  line.once('error', () => { end(false) })
})

/** The second look in a row that finds something wrong is news. One alone may be a proxy that changes its address. */
export class WayOutNews {
  private readonly bad = new Map<string, number>()
  private readonly tell: Tell
  constructor(tell: Tell) { this.tell = tell }

  private note(what: string, isFine: boolean, wrong: () => void, right: () => void): void {
    const before = this.bad.get(what) ?? 0
    if (isFine) {
      this.bad.delete(what)
      if (before >= 2) right()
      return
    }
    this.bad.set(what, before + 1)
    if (before + 1 === 2) wrong()
  }

  look(status: Status | undefined): void {
    this.note('router', status?.ready === true, () => {
      this.tell('Nothing goes out right now', status?.problem === undefined ? 'The way out doesn\'t answer, so I reach neither the web nor my AI model. This shows why, on the server: nyx logs egress' : `The way out stays closed: ${status.problem}.`, 'high')
    }, () => { this.tell('The way out works again', 'What waited can go on.', 'normal') })
    for (const { name, health } of status?.proxies ?? []) {
      this.note(`proxy ${name}`, health?.works !== false, () => {
        this.tell(`Your proxy "${name}" is down`, 'What you send through it stands still until it is back. Nothing went out another way. You can see and change it under Settings, Network and proxies.', 'normal')
      }, () => { this.tell(`Your proxy "${name}" is back`, 'What belongs to it goes out again.', 'normal') })
    }
    for (const what of this.bad.keys()) if (status?.ready === true && what.startsWith('proxy ') && !status.proxies.some(({ name }) => what === `proxy ${name}`)) this.bad.delete(what)
  }
}

export function watchWayOut({ socket }: WayOut, tell: Tell, everyMs: number = 30_000): Disposer {
  const news = new WayOutNews(tell)
  const look = (): void => { void askRouter<Status>(socket, 'GET', '/status').then((status) => { news.look(status) }, () => { news.look(undefined) }) }
  look()
  const timer = setInterval(look, everyMs)
  timer.unref()
  void getsPast().then((isOpen) => {
    if (isOpen) tell('The way out has a hole', 'I could reach the internet without the router, with the address of this server. Run "nyx start" so container network isolation closes the other ways again.', 'high')
  })
  return () => { clearInterval(timer) }
}

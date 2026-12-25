/**
 * What she can do, with a switch for each ability, and which service comes first where several can do the same.
 * @module @nyx-os/web/ability-routes
 */

import { putFirst, type AbilityRegistry, type Disposer, type NyxHttpServer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

export function registerAbilityRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const abilities = (): AbilityRegistry => kernel.require<AbilityRegistry>('abilities')
  const read = (): object => ({
    abilities: abilities().list().map(({ id, name, about, isFixed = false, startsOff = false }) => ({ id, name, about, isFixed, startsOff, isOn: abilities().isOn(id) })),
  })
  const post = (path: string, run: (body: JsonBody) => object): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 4096))) },
  })
  return [
    http.register({ kind: 'exact', method: 'GET', path: '/api/abilities', auth: 'required', handler: async (_req, res) => { await sendJson(res, read) } }),
    post('/api/abilities', (body) => {
      const ability = abilities().list().find(item => item.id === text(body.id))
      if (ability === undefined || ability.isFixed === true || typeof body.isOn !== 'boolean') throw new RequestError('There is nothing like that to switch.')
      abilities().turn(ability.id, body.isOn)
      return read()
    }),
    post('/api/slots/first', (body) => {
      const slot = abilities().slot(text(body.slot))
      const maker = slot?.makers.find(item => item.id === text(body.maker) && item.isLastResort !== true)
      if (slot === undefined || maker === undefined) throw new RequestError('There is nothing like that to choose.')
      putFirst(kernel.require<SettingsStore>('settings'), slot.id, maker.id)
      return {}
    }),
  ]
}

/** The owner connects something for an ability, so they want it, whatever they chose before. */
export function wants(kernel: NyxKernel, abilityId: string): void {
  const abilities = kernel.get<AbilityRegistry>('abilities')
  if (abilities?.isOn(abilityId) === false) abilities.turn(abilityId, true)
}

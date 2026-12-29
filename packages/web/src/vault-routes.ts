/**
 * Owner's encrypted personal vault API: payment cards and contact/shipping/identity profiles.
 * Card numbers and CVCs go into `CredentialsVault` and NEVER come back out over HTTP.
 * @module @nyx-os/web/vault-routes
 */

import {
  PersonalVault,
  PersonalVaultError,
  VAULT_CRYPTO_INFO,
  type CredentialsVault,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
  type SettingsStore,
} from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

export function registerVaultRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const vault = (): PersonalVault => new PersonalVault(
    () => kernel.require<CredentialsVault>('vault'),
    () => kernel.require<SettingsStore>('settings'),
  )
  const snapshot = (): object => ({
    cards: vault().listCards().toSorted((a, b) => b.savedAt - a.savedAt),
    profiles: vault().listProfiles().toSorted((a, b) => b.savedAt - a.savedAt),
    encryption: VAULT_CRYPTO_INFO,
  })
  const post = (path: string, run: (body: JsonBody) => object): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => {
      await sendJson(res, async () => {
        try { return run(await readJson(req, 32_768)) }
        catch (error) {
          if (error instanceof PersonalVaultError) throw new RequestError(error.message)
          throw error
        }
      })
    },
  })

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/vault', auth: 'required',
      handler: async (_req, res) => { await sendJson(res, snapshot) },
    }),
    http.register({
      kind: 'exact', method: 'GET', path: '/api/vault/profile/read', auth: 'required',
      handler: async (_req, res, url) => {
        await sendJson(res, () => {
          const id = (url.searchParams.get('id') ?? '').trim()
          const summary = vault().listProfiles().find(item => item.id === id)
          const data = summary === undefined ? undefined : vault().readProfile(summary.id)
          if (summary === undefined || data === undefined) throw new RequestError('That saved profile no longer exists.', 404)
          return { profile: { id: summary.id, label: summary.label, ...data } }
        })
      },
    }),
    post('/api/vault/card/save', (body) => {
      const id = text(body.id)
      vault().saveCard({
        ...(id === '' ? {} : { id }),
        label: text(body.label),
        holder: text(body.holder),
        ...(typeof body.number === 'string' && body.number.trim() !== '' ? { number: body.number } : {}),
        expMonth: text(body.expMonth),
        expYear: text(body.expYear),
        ...(typeof body.cvc === 'string' && body.cvc.trim() !== '' ? { cvc: body.cvc } : {}),
        ...(body.clearCvc === true ? { clearCvc: true } : {}),
        billingZip: text(body.billingZip),
        note: text(body.note),
      })
      return snapshot()
    }),
    post('/api/vault/card/remove', (body) => {
      vault().removeCard(text(body.id))
      return snapshot()
    }),
    post('/api/vault/profile/save', (body) => {
      const id = text(body.id)
      vault().saveProfile({
        ...(id === '' ? {} : { id }),
        label: text(body.label),
        fullName: text(body.fullName),
        firstName: text(body.firstName),
        lastName: text(body.lastName),
        email: text(body.email),
        phone: text(body.phone),
        company: text(body.company),
        jobTitle: text(body.jobTitle),
        address1: text(body.address1),
        address2: text(body.address2),
        city: text(body.city),
        state: text(body.state),
        postalCode: text(body.postalCode),
        country: text(body.country),
        dateOfBirth: text(body.dateOfBirth),
        taxId: text(body.taxId),
        notes: text(body.notes),
      })
      return snapshot()
    }),
    post('/api/vault/profile/remove', (body) => {
      vault().removeProfile(text(body.id))
      return snapshot()
    }),
  ]
}

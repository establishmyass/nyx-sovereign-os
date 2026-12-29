import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createNyxOs } from '../src/index.ts'

const tempDirs: string[] = []
let activeOs: Awaited<ReturnType<typeof createNyxOs>> | undefined

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  if (activeOs !== undefined) {
    await activeOs.shutdown()
    activeOs = undefined
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Personal Vault Web API & vault_info Bot tool integration', () => {
  it('stores cards and profiles via /api/vault, exposes non-secret summaries to vault_info & browser, and never leaks card PAN/CVC', async () => {
    const homeDir = makeTempDir('nyx-vault-e2e-')
    const workspaceRoot = makeTempDir('nyx-vault-ws-')

    activeOs = await createNyxOs({
      homeDir,
      workspaceRoot,
      port: 0,
      authToken: 'vault-test-token',
      env: {},
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
    })
    await activeOs.listen()
    const base = activeOs.http.baseUrl
    const headers = { authorization: 'Bearer vault-test-token', 'content-type': 'application/json' }

    // 1. Save a payment card and contact profile via authenticated Web API.
    const saveCardRes = await fetch(`${base}/api/vault/card/save`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        label: 'Cloud Visa',
        holder: 'Jordan Lee',
        number: '4532 0151 1283 0366',
        expMonth: '11',
        expYear: '2029',
        cvc: '412',
        billingZip: '10001',
        note: 'Primary cloud card',
      }),
    })
    expect(saveCardRes.status).toBe(200)
    const cardPayload = await saveCardRes.json() as {
      cards: { id: string; label: string; brand: string; last4: string; hasCvc: boolean }[]
      encryption: { version: number; cipher: string; perWriteKdf: string }
    }
    expect(cardPayload.encryption).toMatchObject({ version: 3, cipher: 'AES-256-GCM', perWriteKdf: 'HKDF-SHA512' })
    expect(cardPayload.cards).toHaveLength(1)
    expect(cardPayload.cards[0]).toMatchObject({ label: 'Cloud Visa', brand: 'Visa', last4: '0366', hasCvc: true })
    // HTTP response must NEVER contain PAN or CVC.
    const cardJson = JSON.stringify(cardPayload)
    expect(cardJson).not.toContain('4532015112830366')
    expect(cardJson).not.toContain('412')

    const saveProfileRes = await fetch(`${base}/api/vault/profile/save`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        label: 'Personal',
        fullName: 'Jordan Lee',
        email: 'jordan@example.test',
        phone: '+1 212-555-0144',
        address1: '100 Main St',
        city: 'New York',
        state: 'NY',
        postalCode: '10001',
        country: 'US',
        taxId: 'TIN-55-8889999',
      }),
    })
    expect(saveProfileRes.status).toBe(200)
    const profilePayload = await saveProfileRes.json() as { profiles: { id: string; label: string }[] }
    const profileId = profilePayload.profiles[0]!.id

    // 2. Owner edit endpoint returns full decrypted contact fields cleanly.
    const readProfileRes = await fetch(`${base}/api/vault/profile/read?id=${encodeURIComponent(profileId)}`, { headers })
    expect(readProfileRes.status).toBe(200)
    const readData = await readProfileRes.json() as { profile: { address1: string; taxId: string } }
    expect(readData.profile).toMatchObject({ address1: '100 Main St', taxId: 'TIN-55-8889999' })

    // 3. Bot's `vault_info` tool can list cards/profiles and read contact info while NEVER leaking PAN/CVC.
    const listOutcome = await activeOs.tools.invoke('vault_info', { op: 'list' }, { sessionId: 'vault-chat', actor: 'nyx' })
    expect(listOutcome.ok).toBe(true)
    const listed = JSON.parse(listOutcome.output) as { cards: { label: string; last4: string }[]; profiles: { label: string }[] }
    expect(listed.cards).toEqual([expect.objectContaining({ label: 'Cloud Visa', last4: '0366' })])
    expect(listOutcome.output).not.toContain('4532015112830366')
    expect(listOutcome.output).not.toContain('412')

    const profDefault = await activeOs.tools.invoke('vault_info', { op: 'profile', profile: 'Personal' }, { sessionId: 'vault-chat', actor: 'nyx' })
    expect(profDefault.ok).toBe(true)
    expect(JSON.parse(profDefault.output)).toMatchObject({ fullName: 'Jordan Lee', address1: '100 Main St', city: 'New York' })
    expect(profDefault.output).not.toContain('TIN-55-8889999')

    const profSensitive = await activeOs.tools.invoke('vault_info', { op: 'profile', profile: 'Personal', includeSensitive: true }, { sessionId: 'vault-chat', actor: 'nyx' })
    expect(JSON.parse(profSensitive.output)).toMatchObject({ taxId: 'TIN-55-8889999' })

    // 4. Browser tool automatically advertises saved cards & profiles to the Bot in `worksWith`.
    const browserTool = activeOs.tools.get('browser')
    const hint = browserTool?.worksWith?.({ sessionId: 'vault-chat' }) ?? ''
    expect(hint).toContain('Cloud Visa (Visa •••• 0366)')
    expect(hint).toContain('Personal (Jordan Lee)')

    // 5. Removing card & profile deletes them cleanly.
    const cardId = cardPayload.cards[0]!.id
    expect((await fetch(`${base}/api/vault/card/remove`, { method: 'POST', headers, body: JSON.stringify({ id: cardId }) })).status).toBe(200)
    expect((await fetch(`${base}/api/vault/profile/remove`, { method: 'POST', headers, body: JSON.stringify({ id: profileId }) })).status).toBe(200)
    const after = await (await fetch(`${base}/api/vault`, { headers })).json() as { cards: unknown[]; profiles: unknown[] }
    expect(after.cards).toEqual([])
    expect(after.profiles).toEqual([])
  })
})

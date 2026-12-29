import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CredentialsVault,
  PersonalVault,
  PersonalVaultError,
  SettingsStore,
  VAULT_CRYPTO_INFO,
  detectCardBrand,
  vaultKeyFrom,
} from '../src/index.ts'

const dirs: string[] = []
function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('CredentialsVault v3 (per-write HKDF-SHA512 + AES-256-GCM)', () => {
  it('uses fresh 32-byte per-write salts, reads legacy v2 envelopes, and exposes crypto metadata', () => {
    expect(VAULT_CRYPTO_INFO).toMatchObject({
      version: 3,
      cipher: 'AES-256-GCM',
      perWriteKdf: 'HKDF-SHA512',
      postQuantumSymmetricBits: 128,
    })

    const homeDir = makeDir('nyx-vault-v3-')
    const masterKey = 'post-quantum-passphrase-test'
    const masterSalt = randomBytes(16)
    writeFileSync(join(homeDir, '.master.salt'), masterSalt)
    // Seed a legacy v2 envelope and confirm v3 opens it cleanly without data loss.
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', vaultKeyFrom(masterKey, masterSalt), iv)
    cipher.setAAD(Buffer.from('nyx-vault-v2'))
    const ciphertext = Buffer.concat([cipher.update('{"LEGACY_V2":"alive"}'), cipher.final()]).toString('base64')
    writeFileSync(
      join(homeDir, 'vault.enc.json'),
      JSON.stringify({ version: 2, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext }),
    )

    const vault = new CredentialsVault({ homeDir, masterKey })
    expect(vault.resolve('LEGACY_V2')).toBe('alive')

    vault.setSecret('FIRST', 'alpha-1')
    const write1 = JSON.parse(readFileSync(join(homeDir, 'vault.enc.json'), 'utf8')) as { version: number; salt: string; iv: string }
    vault.setSecret('SECOND', 'beta-2')
    const write2 = JSON.parse(readFileSync(join(homeDir, 'vault.enc.json'), 'utf8')) as { version: number; salt: string; iv: string }

    expect(write1.version).toBe(3)
    expect(write2.version).toBe(3)
    expect(write1.salt).not.toBe(write2.salt)
    expect(write1.iv).not.toBe(write2.iv)

    const reopened = new CredentialsVault({ homeDir, masterKey })
    expect(reopened.resolve('LEGACY_V2')).toBe('alive')
    expect(reopened.resolve('FIRST')).toBe('alpha-1')
    expect(reopened.resolve('SECOND')).toBe('beta-2')
  })
})

describe('PersonalVault (encrypted payment cards and contact profiles)', () => {
  it('encrypts card PAN and CVC in vault only, blocks plugin access, and masks formatted card numbers', () => {
    const dir = makeDir('nyx-pv-card-')
    const vault = new CredentialsVault({ homeDir: dir, env: {} })
    const settings = new SettingsStore(join(dir, 'settings.json'))
    const pv = new PersonalVault(() => vault, () => settings)

    expect(detectCardBrand('4111111111111111')).toBe('Visa')
    expect(detectCardBrand('5500000000000004')).toBe('Mastercard')
    expect(detectCardBrand('378282246310005')).toBe('Amex')
    expect(detectCardBrand('6221260000000000')).toBe('UnionPay')

    const saved = pv.saveCard({
      label: 'Mercury Business',
      holder: 'Alex Chen',
      number: '4242 4242 4242 4242',
      expMonth: '8',
      expYear: '29',
      cvc: '789',
      billingZip: '94107',
      note: 'SaaS & cloud',
    })
    expect(saved).toMatchObject({
      label: 'Mercury Business',
      brand: 'Visa',
      last4: '4242',
      expMonth: '08',
      expYear: '2029',
      holder: 'Alex Chen',
      billingZip: '94107',
      hasCvc: true,
    })

    // Raw PAN & CVC must never appear in settings.json or unencrypted vault file!
    const rawSettings = readFileSync(join(dir, 'settings.json'), 'utf8')
    const rawVault = readFileSync(join(dir, 'vault.enc.json'), 'utf8')
    expect(rawSettings).not.toContain('4242424242424242')
    expect(rawSettings).not.toContain('789')
    expect(rawVault).not.toContain('4242424242424242')

    // Plugins / third-party tools must never read CARD_ or PROFILE_ secrets even in legacy mode.
    expect(vault.resolveForTool(`CARD_${saved.id.toUpperCase()}_NUMBER`, 'some-plugin', true)).toBeUndefined()
    expect(vault.resolveForTool(`CARD_${saved.id.toUpperCase()}_CVC`, 'some-plugin', true)).toBeUndefined()

    // Editing without resupplying card number keeps encrypted PAN & CVC intact.
    const edited = pv.saveCard({
      id: saved.id,
      label: 'Mercury SaaS',
      holder: 'Alex Chen',
      expMonth: '09',
      expYear: '2030',
    })
    expect(edited.last4).toBe('4242')
    expect(edited.hasCvc).toBe(true)
    expect(pv.cardSecrets(saved.id)).toEqual({ number: '4242424242424242', cvc: '789' })
    expect(pv.findCard('4242')?.id).toBe(saved.id)
    expect(pv.findCard('mercury')?.id).toBe(saved.id)

    // Masking scrubs raw, space-grouped, and dash-grouped PANs.
    expect(pv.maskCardSecrets('Paid with 4242 4242 4242 4242 and 4242-4242-4242-4242 (4242424242424242)')).toBe(
      'Paid with •••• and •••• (••••)',
    )

    // Invalid expiry throws PersonalVaultError.
    expect(() => pv.saveCard({ label: 'Bad', holder: 'A', number: '4242424242424242', expMonth: '13', expYear: '2029' })).toThrow(PersonalVaultError)

    pv.removeCard(saved.id)
    expect(pv.listCards()).toEqual([])
    expect(pv.cardSecrets(saved.id)).toEqual({ number: '', cvc: '' })
  })

  it('encrypts full contact/shipping/identity profile data in vault and splits full names automatically', () => {
    const dir = makeDir('nyx-pv-profile-')
    const vault = new CredentialsVault({ homeDir: dir, env: {} })
    const settings = new SettingsStore(join(dir, 'settings.json'))
    const pv = new PersonalVault(() => vault, () => settings)

    const summary = pv.saveProfile({
      label: 'Company HQ',
      fullName: 'Lin Wei',
      email: 'lin@acme.test',
      phone: '+1 415-555-0199',
      company: 'Acme Labs',
      address1: '500 Howard St',
      city: 'San Francisco',
      state: 'CA',
      postalCode: '94105',
      country: 'United States',
      taxId: 'EIN-99-1234567',
    })
    expect(summary).toMatchObject({
      label: 'Company HQ',
      fullName: 'Lin Wei',
      citySummary: 'San Francisco, CA, United States',
      hasSensitiveId: true,
    })

    // Sensitive address/phone/taxId live only in encrypted vault.enc.json, never in settings.json!
    const rawSettings = readFileSync(join(dir, 'settings.json'), 'utf8')
    expect(rawSettings).not.toContain('EIN-99-1234567')
    expect(rawSettings).not.toContain('500 Howard St')
    expect(vault.resolveForTool(`PROFILE_${summary.id.toUpperCase()}_DATA`, 'some-plugin', true)).toBeUndefined()

    const data = pv.readProfile(summary.id)
    expect(data).toMatchObject({
      fullName: 'Lin Wei',
      firstName: 'Lin',
      lastName: 'Wei',
      company: 'Acme Labs',
      address1: '500 Howard St',
      taxId: 'EIN-99-1234567',
    })
    expect(pv.findProfile('company')?.id).toBe(summary.id)

    pv.removeProfile(summary.id)
    expect(pv.listProfiles()).toEqual([])
    expect(pv.readProfile(summary.id)).toBeUndefined()
  })
})

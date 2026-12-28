import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CredentialsVault } from '@nyx-os/kernel'
import type { DeliveryStep } from '../src/delivery.ts'
import { ForgeStore } from '../src/store.ts'

const original = { sessionId: 'goal:goal_trial:turn:1', callId: '1:0', tool: 'mail_draft' }
const next = { ...original, sessionId: 'goal:goal_trial:turn:2', callId: '2:0' }
const kind = 'mail:send'
const payload = { from: 'sender@example.invalid', to: 'test@example.invalid', text: 'Local trial' }
const sender = (nonce: string) => 'local account ' + nonce
const evidence = { accountId: 'a'.repeat(64), messageId: '<trial@example.invalid>', sha256: 'b'.repeat(64) }

describe('SMTP envelope recovery before the body leaves', () => {
  let folder: string
  let file: string
  let db: DatabaseSync
  let store: ForgeStore
  let vault: CredentialsVault
  const openVault = () => new CredentialsVault({ homeDir: folder, env: {} })
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-mail-envelope-'))
    file = join(folder, 'forge.sqlite')
    store = new ForgeStore(file)
    vault = openVault()
    db = new DatabaseSync(file)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    db.close()
    store.close()
    rmSync(folder, { recursive: true, force: true })
  })

  function begin(options: {
    step?: DeliveryStep, retry?: DeliveryStep, bot?: string, actor?: string, review?: boolean,
    noSender?: boolean, noVault?: boolean,
  } = {}) {
    const draft = store.createDraft({ kind, title: 'Local', target: 'Test', payload }, options.bot, options.review)
    expect(store.claimDraft(draft.id, options.actor ?? 'nyx')).toBe(true)
    const attempt = store.delivery.start(options.step ?? original, draft.id, kind, payload, options.noVault ? undefined : vault, options.retry)!
    attempt.checkSender!(options.noSender ? () => '' : sender)
    return { draft, attempt }
  }
  const row = (step: DeliveryStep = original) => db.prepare(
    'SELECT envelope,sender,credential,proof FROM delivery_steps WHERE session=? AND call_id=?',
  ).get(step.sessionId, step.callId)!
  const restart = () => {
    store.close()
    store = new ForgeStore(file)
    store.freeStuckDrafts()
    vault = openVault()
  }

  it('retires a stuck draft once on another connection and fences the original sender', () => {
    const { draft, attempt } = begin()
    attempt.prepareMail(evidence)
    attempt.onEnvelopeReady!()
    const ready = row()
    expect(ready.envelope).toBeTruthy()
    expect(ready.sender).toBeTruthy()
    expect(ready.credential).toBeTruthy()
    const other = new ForgeStore(file)
    try {
      const reopened = openVault()
      expect(other.delivery.retireEnvelope(original, reopened)).toBe(false)
      expect(other.getDraft(draft.id)?.status).toBe('approved')
      other.freeStuckDrafts()
      expect(store.getDraft(draft.id)?.status).toBe('failed')
      expect(other.delivery.retireEnvelope(original, reopened)).toBe(true)
      expect(row()).toMatchObject({ envelope: '', credential: '', sender: ready.sender, proof: '' })
      expect(() => attempt.beforeData!()).toThrow()
      expect(() => attempt.onEnvelopeReady!()).toThrow()
      expect(other.delivery.retireEnvelope(original, reopened)).toBe(false)
      expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
      expect(store.getDraft(draft.id)?.status).toBe('failed')
      expect(store.delivery.previous(next.sessionId, kind, payload)).toBe('unknown')
      expect(store.delivery.previous(next.sessionId, kind, payload, original)).toBeUndefined()
      expect(store.delivery.previous(next.sessionId, kind, { ...payload, text: 'Changed.' }, original)).toBe('unknown')
    } finally { other.close() }
  })

  it('allows one body write and retains the sent-copy reference when the wire wins', () => {
    const { attempt, draft } = begin()
    attempt.prepareMail(evidence)
    expect(() => attempt.beforeData!()).toThrow()
    attempt.onEnvelopeReady!()
    expect(() => attempt.onEnvelopeReady!()).toThrow()
    const ready = row()
    expect(ready.envelope).toBeTruthy()
    attempt.beforeData!()
    expect(row()).toMatchObject({ ...ready, envelope: '' })
    expect(() => attempt.beforeData!()).toThrow()
    const other = new ForgeStore(file)
    try {
      other.freeStuckDrafts()
      expect(other.delivery.retireEnvelope(original, openVault())).toBe(false)
      expect(other.delivery.unresolved(original.sessionId, original.callId)).toBe(true)
      expect(row().credential).toBe(ready.credential)
      // A late final acceptance belongs to this exact submission.
      attempt.record('mail-accepted')
      expect(other.getDraft(draft.id)?.status).toBe('executed')
      expect(row()).toMatchObject({ envelope: '', credential: '', sender: '', proof: 'mail-accepted' })
      expect(other.delivery.retireEnvelope(original, openVault())).toBe(false)
    } finally { other.close() }
  })

  it('rejects an old transport even between startup cleanup and the retirement claim', () => {
    const { attempt } = begin()
    attempt.onEnvelopeReady!()
    const other = new ForgeStore(file)
    try {
      other.freeStuckDrafts()
      expect(() => attempt.beforeData!()).toThrow()
      expect(other.delivery.retireEnvelope(original, openVault())).toBe(true)
    } finally { other.close() }
  })

  it('migrates an older journal without inventing an envelope record', () => {
    begin()
    db.exec('ALTER TABLE delivery_steps DROP COLUMN envelope')
    restart()
    expect(row().sender).toBeTruthy()
    expect(row().envelope).toBe('')
    expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
    expect(store.delivery.unresolved(original.sessionId)).toBe(true)
  })

  it.each([
    { age: -1, eligible: false }, { age: 0, eligible: true },
    { age: 300_000, eligible: true }, { age: 300_001, eligible: false },
  ])('checks the persisted envelope time at age $age ms', ({ age, eligible }) => {
    const at = 1_800_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(at)
    begin().attempt.onEnvelopeReady!()
    restart()
    expect(store.delivery.retireEnvelope(original, vault, at + age)).toBe(eligible)
  })

  it.each([
    { label: 'a different bot', bot: 'bookkeeper' },
    { label: 'an owner decision', actor: 'owner' },
    { label: 'a draft requiring review', review: true },
    { label: 'an unbound sender', noSender: true },
    { label: 'no vault when dispatched', noVault: true },
    { label: 'another tool', step: { ...original, tool: 'draft_decide' } },
  ])('never automatically retires an envelope with $label', options => {
    const { attempt } = begin(options)
    attempt.onEnvelopeReady?.()
    restart()
    expect(store.delivery.retireEnvelope(options.step ?? original, vault)).toBe(false)
    expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
  })

  it.each(['envelope', 'intent', 'sender', 'marker'] as const)('rejects a changed %s after restart', field => {
    begin().attempt.onEnvelopeReady!()
    expect(row().envelope).toBeTruthy()
    db.prepare(`UPDATE delivery_steps SET ${field} = ? WHERE call_id = ?`).run('changed', original.callId)
    restart()
    expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
    expect(store.delivery.unresolved(original.sessionId)).toBe(true)
  })

  it('does not accept another vault or a sealed envelope from a different call', () => {
    const second = { ...original, callId: '1:1' }
    begin().attempt.onEnvelopeReady!()
    begin({ step: second }).attempt.onEnvelopeReady!()
    db.prepare('UPDATE delivery_steps SET envelope = ? WHERE call_id = ?').run(row().envelope!, second.callId)
    restart()
    const wrong = new CredentialsVault({ homeDir: join(folder, 'another'), env: {} })
    expect(store.delivery.retireEnvelope(original, wrong)).toBe(false)
    expect(store.delivery.retireEnvelope(second, vault)).toBe(false)
    expect(store.delivery.retireEnvelope(original, vault)).toBe(true)
  })

  it('never gives an interrupted retry another automatic attempt', () => {
    begin().attempt.onEnvelopeReady!()
    restart()
    expect(store.delivery.retireEnvelope(original, vault)).toBe(true)
    const { attempt } = begin({ step: next, retry: original })
    attempt.onEnvelopeReady!()
    expect(row(next).envelope).toBe('')
    restart()
    expect(store.delivery.retireEnvelope(next, vault)).toBe(false)
    expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
    expect(store.delivery.unresolved(next.sessionId)).toBe(true)
  })
})

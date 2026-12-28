import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CredentialsVault, SettingsStore, Slot } from '@nyx-os/kernel'
import { LocalWorkspace } from '@nyx-os/workspace'
import { imapWay } from '../../adapters/src/index.ts'
import { AccountBook } from '../src/accounts/index.ts'
import type { DeliveryStep } from '../src/delivery.ts'
import { ForgeStore } from '../src/store.ts'
import { startImapStandin } from './support/imap-standin.ts'
import { startSmtpStandin } from './support/smtp-standin.ts'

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

  it('does not infer non-submission from a staged account with no native preflight', () => {
    const { attempt } = begin()
    expect(() => attempt.onEnvelopeReady!()).toThrow()
    expect(() => attempt.beforeData!()).toThrow()
    expect(row().envelope).toBe('')
    restart()
    expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
    expect(store.delivery.unresolved(original.sessionId)).toBe(true)
  })

  it('can retire a connection before RCPT and fences the old wire before DATA', () => {
    const { attempt } = begin()
    attempt.prepareMail(evidence)
    attempt.onConnectStart!()
    const started = row()
    expect(started.envelope).toBeTruthy()
    expect(String(started.envelope)).not.toContain(payload.from)
    expect(() => attempt.onConnectStart!()).toThrow()
    expect(() => attempt.beforeData!()).toThrow()
    const other = new ForgeStore(file)
    try {
      expect(other.delivery.retireEnvelope(original, vault)).toBe(false)
      other.freeStuckDrafts()
      expect(other.delivery.retireEnvelope(original, openVault())).toBe(true)
      expect(row()).toMatchObject({ sender: started.sender, envelope: '', credential: '', proof: '' })
      expect(() => attempt.onEnvelopeReady!()).toThrow()
      expect(() => attempt.beforeData!()).toThrow()
      expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
      expect(store.delivery.previous(next.sessionId, kind, payload, original)).toBeUndefined()
      expect(store.delivery.previous(next.sessionId, kind, { ...payload, to: 'changed@example.invalid' }, original)).toBe('unknown')
      const retry = begin({ step: next, retry: original }).attempt
      retry.onConnectStart!()
      expect(row(next).envelope).toBe('')
      restart()
      expect(store.delivery.retireEnvelope(next, vault)).toBe(false)
    } finally { other.close() }
  })

  it.each(['connect', 'ready'])('clears the %s evidence after an explicit refusal', stage => {
    const { attempt } = begin()
    attempt.prepareMail(evidence)
    attempt.onConnectStart!()
    if (stage === 'ready') attempt.onEnvelopeReady!()
    expect(row().envelope).toBeTruthy()
    attempt.onNotSent!()
    expect(row()).toMatchObject({ envelope: '', credential: '', proof: '' })
    expect(() => attempt.onEnvelopeReady!()).toThrow()
    expect(() => attempt.beforeData!()).toThrow()
    restart()
    expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
  })

  it('preserves a real RCPT refusal and forgets the preflight evidence in the account book', async () => {
    const [imap, smtp] = await Promise.all([startImapStandin(), startSmtpStandin({ refuse: payload.to })])
    try {
      const book = new AccountBook({
        ways: new Slot({ id: 'mail-ways', secret: () => undefined }, [imapWay]),
        settings: new SettingsStore(), vault, workspace: new LocalWorkspace({ root: folder }), timeZone: () => 'UTC',
      })
      await book.add({ provider: 'other', address: payload.from, password: 'app-pass',
        smtpHost: `127.0.0.1:${smtp.port}`, imapHost: `127.0.0.1:${imap.port}` })
      const { attempt } = begin({ noSender: true })
      const checkpoints: string[] = []
      await expect(book.send(payload, () => attempt.record('mail-accepted'), attempt.prepareMail, attempt.checkSender, {
        ...attempt,
        onConnectStart() {
          attempt.onConnectStart!()
          expect(row().envelope).toBeTruthy()
          checkpoints.push('connect')
        },
        onNotSent() {
          attempt.onNotSent!()
          checkpoints.push('refused')
        },
      })).rejects.toMatchObject({ name: 'NotSentError', sent: 'no', message: expect.stringContaining('No such person') })
      expect(checkpoints).toEqual(['connect', 'refused'])
      expect(smtp.submissions).toBe(0)
      expect(row()).toMatchObject({ envelope: '', proof: '' })
      restart()
      expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
    } finally { await Promise.all([smtp.close(), imap.close()]) }
  })

  it.each(['envelope', 'sender', 'intent', 'marker'] as const)('cannot replace a changed preflight %s at RCPT', field => {
    const { attempt } = begin()
    attempt.onConnectStart!()
    db.prepare(`UPDATE delivery_steps SET ${field} = ? WHERE call_id = ?`).run('changed', original.callId)
    const held = row().envelope
    expect(() => attempt.onEnvelopeReady!()).toThrow()
    expect(() => attempt.beforeData!()).toThrow()
    expect(row().envelope).toBe(held)
    restart()
    expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
  })

  it('cannot use the earlier preflight token to claim the body after RCPT', () => {
    const { attempt } = begin()
    attempt.onConnectStart!()
    const preflight = row().envelope
    attempt.onEnvelopeReady!()
    expect(row().envelope).not.toBe(preflight)
    db.prepare('UPDATE delivery_steps SET envelope=?').run(preflight!)
    expect(() => attempt.beforeData!()).toThrow()
    expect(row().envelope).toBe(preflight)
  })

  it('accepts the original sealed post-RCPT format after an upgrade', () => {
    const { attempt, draft } = begin()
    const { sender, intent } = db.prepare('SELECT sender,intent FROM delivery_steps').get()!
    const purpose = 'smtp-ready:v1:delivery-mail:v1:' +
      JSON.stringify([original.sessionId, original.callId, original.tool, draft.id, attempt.marker]) + intent + sender
    const record = vault.seal(String(Date.now()), purpose)
    db.prepare('UPDATE delivery_steps SET envelope=?').run(record)
    restart()
    expect(store.delivery.retireEnvelope(original, vault)).toBe(true)
    expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
  })

  it('retires a stuck draft once on another connection and fences the original sender', () => {
    const { draft, attempt } = begin()
    attempt.prepareMail(evidence)
    attempt.onConnectStart!()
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
    attempt.onConnectStart!()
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
    attempt.onConnectStart!()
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
  ])('checks the persisted connection time at age $age ms', ({ age, eligible }) => {
    const at = 1_800_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(at)
    begin().attempt.onConnectStart!()
    restart()
    expect(store.delivery.retireEnvelope(original, vault, at + age)).toBe(eligible)
  })

  it('does not reset the five minute age when RCPT succeeds later', () => {
    const at = 1_800_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at)
    const { attempt } = begin()
    attempt.onConnectStart!()
    clock.mockReturnValue(at + 60_000)
    attempt.onEnvelopeReady!()
    restart()
    expect(store.delivery.retireEnvelope(original, vault, at - 1)).toBe(false)
    expect(store.delivery.retireEnvelope(original, vault, at + 300_001)).toBe(false)
    expect(store.delivery.retireEnvelope(original, vault, at + 300_000)).toBe(true)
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
    attempt.onConnectStart?.()
    attempt.onEnvelopeReady?.()
    restart()
    expect(store.delivery.retireEnvelope(options.step ?? original, vault)).toBe(false)
    expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
  })

  it.each(['envelope', 'intent', 'sender', 'marker'] as const)('rejects a changed %s after restart', field => {
    const { attempt } = begin()
    attempt.onConnectStart!()
    attempt.onEnvelopeReady!()
    expect(row().envelope).toBeTruthy()
    db.prepare(`UPDATE delivery_steps SET ${field} = ? WHERE call_id = ?`).run('changed', original.callId)
    restart()
    expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
    expect(store.delivery.unresolved(original.sessionId)).toBe(true)
  })

  it('does not accept another vault or a sealed envelope from a different call', () => {
    const second = { ...original, callId: '1:1' }
    for (const step of [original, second]) {
      const { attempt } = begin({ step })
      attempt.onConnectStart!()
      attempt.onEnvelopeReady!()
    }
    db.prepare('UPDATE delivery_steps SET envelope = ? WHERE call_id = ?').run(row().envelope!, second.callId)
    restart()
    const wrong = new CredentialsVault({ homeDir: join(folder, 'another'), env: {} })
    expect(store.delivery.retireEnvelope(original, wrong)).toBe(false)
    expect(store.delivery.retireEnvelope(second, vault)).toBe(false)
    expect(store.delivery.retireEnvelope(original, vault)).toBe(true)
  })

  it('never gives an interrupted retry another automatic attempt', () => {
    const first = begin().attempt
    first.onConnectStart!()
    first.onEnvelopeReady!()
    restart()
    expect(store.delivery.retireEnvelope(original, vault)).toBe(true)
    const { attempt } = begin({ step: next, retry: original })
    attempt.onConnectStart!()
    attempt.onEnvelopeReady!()
    expect(row(next).envelope).toBe('')
    restart()
    expect(store.delivery.retireEnvelope(next, vault)).toBe(false)
    expect(store.delivery.retireEnvelope(original, vault)).toBe(false)
    expect(store.delivery.unresolved(next.sessionId)).toBe(true)
  })
})

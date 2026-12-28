import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CredentialsVault, NyxKernel, ToolRegistry } from '@nyx-os/kernel'
import { NyxForgeService } from '../src/index.ts'

const main = { sessionId: 'app-main', actor: 'owner' }
const analyst = { ...main, sessionId: 'app-with-analyst--main' }
const mention = { ...main, helperId: 'analyst' }
const other = { ...main, helperId: 'other' }
const delegated = { sessionId: 'app-with-other--main:sub:analyst:2178dfca', helperId: 'analyst', actor: 'teammate:analyst' }

describe('private action drafts', () => {
  let home: string, dbPath: string, kernel: NyxKernel, tools: ToolRegistry, forge: NyxForgeService
  async function boot(): Promise<void> {
    kernel = new NyxKernel()
    tools = new ToolRegistry(kernel)
    kernel.provide('vault', new CredentialsVault({ homeDir: home, env: { GMAIL_ACCESS_TOKEN: 'fake' } }))
    kernel.provide('tools', tools)
    forge = await kernel.mount(new NyxForgeService({ dbPath }))
  }
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'nyx-draft-boundaries-'))
    dbPath = join(home, 'drafts.sqlite')
    await boot()
  })
  afterEach(async () => {
    await kernel.shutdown()
    rmSync(home, { recursive: true, force: true })
  })

  it('scopes lists, approval descriptions and decisions before and after restart', async () => {
    const made = await tools.invoke('draft_stage', { kind: 'review', title: 'Private statement', target: 'inbox', payloadJson: '{"bot":"","note":"only analyst"}' }, mention)
    expect(made.ok).toBe(true)
    const { id } = JSON.parse(made.output) as { id: string }
    expect(forge.getDraft(id)?.bot).toBe('analyst')
    const first = forge.stageDraft({ kind: 'review', title: 'Primary only', target: 'owner', payload: {} })
    await kernel.shutdown()
    await boot()
    const args = { id, decision: 'reject' }
    const describeDraft = tools.get('draft_decide')?.describe
    expect(describeDraft?.(args)).toBeUndefined()
    for (const ctx of [main, other, { ...analyst, helperId: 'other' }, { ...mention, actor: 'teammate:other' }]) {
      const listed = await tools.invoke('draft_list', {}, ctx)
      expect(listed.output).not.toContain('Private statement')
      expect(listed.output).not.toContain(id)
      if (ctx.actor === 'owner') expect(describeDraft?.(args, ctx)).toBeUndefined()
      for (const decision of ['approve', 'reject']) {
        const result = await tools.invoke('draft_decide', { id, decision }, ctx)
        expect(result.ok).toBe(false)
        expect(result.output).not.toContain('statement')
        expect(result.output).toBe((await tools.invoke('draft_decide', { id: 'absent', decision }, ctx)).output)
      }
    }
    expect(forge.getDraft(id)?.status).toBe('pending')
    for (const ctx of [analyst, mention, delegated, { ...mention, sessionId: 'goal:one:turn:1', actor: 'goal' }]) {
      const listed = await tools.invoke('draft_list', { status: 'pending' }, ctx)
      expect(listed.output).toContain('Private statement')
      expect(listed.output).not.toContain(first.id)
      expect(describeDraft?.(args, ctx)).toContain('only analyst')
    }
    expect((await tools.invoke('draft_decide', args, analyst)).ok).toBe(true)
    expect(forge.getDraft(id)?.status).toBe('rejected')
    expect(forge.listDrafts()).toHaveLength(2)
    expect(forge.listDrafts('rejected', '')).toHaveLength(0)
  })

  it('carries the runtime bot through service staging before limiting the page', async () => {
    const result = await tools.invoke('connector_execute', {
      connector: 'gmail', op: 'send_email', paramsJson: '{"to":"test@example.invalid","subject":"Analyst report","body":"Draft"}',
    }, mention)
    expect(result.ok, result.output).toBe(true)
    const { draftId } = JSON.parse(result.output) as { draftId: string }
    for (let i = 0; i < 101; i++) forge.stageDraft({ kind: 'review', title: 'For main', target: 'owner', payload: {} })
    expect(forge.listDrafts('pending', 'analyst').map(d => d.id)).toEqual([draftId])
    expect(forge.listDrafts('pending', '')).toHaveLength(100)
  })

  it('keeps unassigned rows after upgrading visible and actionable only through owner controls', async () => {
    const { id } = forge.stageDraft({ kind: 'review', title: 'Legacy title', target: 'owner', payload: {} })
    await kernel.shutdown()
    const db = new DatabaseSync(dbPath)
    try { db.exec('DROP INDEX action_drafts_bot_time; ALTER TABLE action_drafts DROP COLUMN bot') } finally { db.close() }
    await boot()
    expect(forge.listDrafts()).toMatchObject([{ id, bot: null, title: 'Legacy title' }])
    for (const ctx of [main, analyst]) {
      expect((await tools.invoke('draft_list', {}, ctx)).output).not.toContain('Legacy title')
      expect((await tools.invoke('draft_decide', { id, decision: 'reject' }, ctx)).ok).toBe(false)
    }
    expect((await forge.decideDraft({ id, decision: 'reject', actor: 'owner' })).status).toBe('rejected')
  })
})

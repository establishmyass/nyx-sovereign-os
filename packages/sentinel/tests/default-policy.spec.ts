import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxKernel, ToolRegistry, defineTool } from '@nyx-os/kernel'
import { NyxSentinelService, buildPolicyRules, readPolicy, resolveAutonomyPreset, type PendingImApproval, type SentinelRule } from '../src/index.ts'
import { compileSentinelRules, evaluatePolicyRules } from '../src/rules.ts'

describe('what Nyx asks about first', () => {
  let kernel: NyxKernel
  let tools: ToolRegistry
  let sentinel: NyxSentinelService
  let folder: string
  let workspace: string

  async function boot(rules: SentinelRule[] = buildPolicyRules(), blockOnAsk = false): Promise<void> {
    kernel = new NyxKernel()
    tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)
    sentinel = await kernel.mount(new NyxSentinelService({ auditDbPath: ':memory:', rules, workspaceRoot: workspace, blockOnAsk }))
    const any = { type: 'string' } as const
    for (const name of ['bash_exec', 'ssh_exec', 'mesh_dispatch', 'process_manage', 'fs_write', 'fs_edit', 'fs_read', 'channel_send', 'mcp_connect_server', 'draft_decide', 'memory_remember']) {
      tools.register(defineTool({
        name,
        description: name,
        parameters: { op: any, command: any, path: any, to: any, text: any, mode: any, domain: any, decision: any, extra: { type: 'object' } },
        execute: () => 'ran',
      }))
    }
    tools.register(defineTool({ name: 'own_backup', description: 'starts a shell', parameters: {}, runsCommands: true, execute: () => 'ran' }))
  }

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-policy-'))
    workspace = join(folder, 'workspace')
    mkdirSync(join(workspace, '.git'), { recursive: true })
    mkdirSync(join(folder, 'elsewhere'))
    symlinkSync(join(folder, 'elsewhere'), join(workspace, 'link'))
    symlinkSync(join(folder, 'not-there-yet'), join(workspace, 'dangling'))
  })
  afterEach(async () => {
    await kernel.shutdown()
    rmSync(folder, { recursive: true, force: true })
  })

  const run = async (name: string, args: Record<string, unknown>): Promise<boolean> =>
    (await tools.invoke(name, args, { sessionId: 's', actor: 'agent' })).ok

  it('asks before the risky steps and not before the ordinary ones', async () => {
    await boot()
    for (const [name, args] of [
      ['bash_exec', { command: 'touch x' }],
      ['ssh_exec', { command: 'touch x' }],
      ['mesh_dispatch', { command: 'touch x' }],
      ['process_manage', { op: 'start', command: 'touch x' }],
      ['process_manage', { op: 'START', command: 'touch x' }],
      ['own_backup', {}],
      ['fs_write', { path: join(folder, 'elsewhere', 'a.txt') }],
      ['fs_write', { path: '../elsewhere/a.txt' }],
      ['fs_write', { path: 'link/a.txt' }],
      ['fs_write', { path: 'dangling/a.txt' }],
      ['fs_edit', { path: '.git/hooks/pre-commit' }],
      ['fs_read', { path: '/etc/hostname' }],
      ['fs_read', { path: 'link/a.txt' }],
      ['channel_send', { text: 'hi', to: 'boss@example.com' }],
      ['mcp_connect_server', {}],
      ['draft_decide', { decision: 'approve' }],
    ] as const) {
      expect(await run(name, args), `${name} ${JSON.stringify(args)}`).toBe(false)
    }
    for (const [name, args] of [
      ['process_manage', { op: 'list' }],
      ['fs_read', { path: '.git/config' }],
      ['fs_write', { path: 'notes/a.txt' }],
      ['fs_write', { path: join(workspace, 'a.txt') }],
      ['channel_send', { text: 'to the owner' }],
      ['draft_decide', { decision: 'reject' }],
      ['memory_remember', { text: 'x' }],
    ] as const) {
      expect(await run(name, args), `${name} ${JSON.stringify(args)}`).toBe(true)
    }
  })

  it('lets the owner loosen or forbid a group', async () => {
    await boot(buildPolicyRules({ commands: 'deny', files: 'allow' }))
    expect(await run('bash_exec', { command: 'touch x' })).toBe(false)
    expect(await run('fs_write', { path: '/tmp/a.txt' })).toBe(true)
    expect(await run('ssh_exec', { command: 'touch x' })).toBe(false)
  })

  it('checks relative operands of state queries in their actual working directory', async () => {
    await boot()
    mkdirSync(join(workspace, 'notes'))
    symlinkSync(join(folder, 'elsewhere'), join(workspace, 'notes', 'linked'))
    const rules = compileSentinelRules(buildPolicyRules())
    const decision = (command: string, cwd = '.') => evaluatePolicyRules(rules, 'bash_exec', '', {
      args: { command, cwd }, workspaceRoot: workspace, isSeparate: false,
    })?.action
    expect(decision('du -sh notes | head -n 1')).toBe('allow')
    expect(decision('ls .', 'notes')).toBe('allow')
    expect(decision('ls link')).toBe('ask')
    expect(decision('ls linked', 'notes')).toBe('ask')
    expect(decision('ls dangling')).toBe('ask')
    expect(decision('du -s notes/linked/..')).toBe('ask')
  })

  it('uses the command choice for Git metadata when the workspace is isolated', async () => {
    await boot()
    for (const commands of ['ask', 'allow', 'deny'] as const) {
      const rules = compileSentinelRules(buildPolicyRules({ files: 'allow', commands }))
      const write = (path: string) => evaluatePolicyRules(rules, 'fs_write', '', {
        args: { path }, workspaceRoot: workspace, isSeparate: true,
      })?.action
      expect(write('project/.git/config')).toBe(commands)
      expect(write('.git/hooks/pre-commit')).toBe(commands)
      expect(write('project/.gitignore')).toBe(commands === 'allow' ? undefined : commands)
      expect(write('project/notes.txt')).toBe(commands === 'allow' ? undefined : commands)
    }
  })

  it.each([
    ['nested', { extra: { deep: ['rm -rf /'] } }],
    ['behind padding', { command: `${'echo ok; '.repeat(1000)}rm -rf /` }],
  ])('refuses a catastrophic command that is %s, whatever the owner allows', async (_label, args) => {
    await boot(buildPolicyRules({ commands: 'allow' }))
    expect(await run('bash_exec', args)).toBe(false)
    expect(await run('bash_exec', { command: 'echo ok' })).toBe(true)
  })

  it('shows the exact command, and runs it only after a yes', async () => {
    await boot(buildPolicyRules(), true)
    const asked: PendingImApproval[] = []
    kernel.on<PendingImApproval>('sentinel:approval-requested', (approval) => {
      asked.push(approval)
      sentinel.decidePending(approval.code, asked.length === 1 ? 'deny' : 'approve')
    })
    expect(await run('bash_exec', { command: 'make deploy' })).toBe(false)
    expect(await run('bash_exec', { command: 'make deploy' })).toBe(true)
    expect(asked[0]?.detail).toContain('make deploy')
    expect(asked[0]?.reason).toBe('Nyx wants to run a command on the server.')
  })
  it('asks about a step that needs a yes of its own, whatever the owner allowed', async () => {
    await boot(buildPolicyRules({ tools: 'allow' }))
    tools.register(defineTool({ name: 'careful_step', description: 'x', parameters: { key: { type: 'string' } }, needsYes: args => args.key === undefined ? undefined : 'It gets a key.', execute: () => 'ran' }))
    expect(await run('careful_step', {})).toBe(true)
    expect((await tools.invoke('careful_step', { key: 'A' }, { sessionId: 's', actor: 'agent' }))).toMatchObject({ ok: false, output: expect.stringContaining('It gets a key.') })
  })

  const choicesOf = (saved: Record<string, unknown>, isSeparate = false): Record<string, string> => Object.fromEntries(readPolicy({ get: name => saved[name] }, isSeparate).map(({ id, choice }) => [id, choice]))

  it('lets one choice stand for every step that reaches other people, and a choice of its own go before it', () => {
    expect(choicesOf({})).toMatchObject({ messages: 'ask', sharing: 'ask', devices: 'ask' })
    expect(choicesOf({ outsideSteps: 'go' })).toMatchObject({ messages: 'allow', sharing: 'allow', devices: 'ask', commands: 'ask', tools: 'ask', 'own-requests': 'ask' })
    expect(choicesOf({ outsideSteps: 'go', policy: { sharing: 'deny' } })).toMatchObject({ messages: 'allow', sharing: 'deny' })
    for (const odd of ['yes', true, 1, null, { go: true }]) expect(choicesOf({ outsideSteps: odd }).messages).toBe('ask')
  })

  it('asks before commands with every preset and every choice, unless something keeps them apart', () => {
    const commands = (saved: Record<string, unknown>, isSeparate: boolean): string | undefined => readPolicy({ get: name => saved[name] }, isSeparate).find(item => item.id === 'commands')?.choice
    expect(commands({ autonomyPreset: 'approve-for-me' }, false)).toBe('ask')
    expect(commands({ autonomyPreset: 'approve-for-me' }, true)).toBe('allow')
    expect(commands({ autonomyPreset: 'approve-for-me', policy: { commands: 'allow' } }, false)).toBe('ask')
    expect(commands({ autonomyPreset: 'turbo' }, false)).toBe('ask')
    expect(commands({ autonomyPreset: 'turbo' }, true)).toBe('allow')
    expect(commands({ autonomyPreset: 'turbo', policy: { commands: 'deny' } }, true)).toBe('deny')
  })

  it('keeps the stricter one of two old choices, and never lets her say yes to herself', () => {
    expect(choicesOf({ policy: { remote: 'allow', home: 'allow' } }).devices).toBe('allow')
    expect(choicesOf({ policy: { remote: 'allow' } }).devices).toBe('ask')
    expect(choicesOf({ policy: { remote: 'allow', home: 'deny' } }).devices).toBe('deny')
    expect(choicesOf({ policy: { remote: 'deny', devices: 'allow' } }).devices).toBe('allow')
    expect(choicesOf({ policy: { 'own-requests': 'allow' } })['own-requests']).toBe('ask')
    expect(choicesOf({ policy: { 'own-requests': 'deny' } })['own-requests']).toBe('deny')
  })

  it('takes every group from the preset, warns about the widest one, and still never lets her say yes to herself', () => {
    expect(choicesOf({ autonomyPreset: 'turbo' }, true)).toMatchObject({ commands: 'allow', messages: 'allow', money: 'ask', devices: 'ask' })
    // Where nothing keeps her programs apart, one command could answer every other question for her.
    for (const autonomyPreset of ['approve-for-me', 'turbo', 'full-access']) expect(choicesOf({ autonomyPreset }), autonomyPreset).toMatchObject({ commands: 'ask', files: 'ask' })
    expect(choicesOf({ policy: { commands: 'allow', files: 'allow', mailbox: 'allow' } })).toMatchObject({ commands: 'ask', files: 'ask', mailbox: 'allow' })
    expect(choicesOf({ policy: { commands: 'deny' } }).commands).toBe('deny')
    expect(choicesOf({ autonomyPreset: 'full-access' })).toMatchObject({ devices: 'allow', money: 'ask', 'own-requests': 'ask' })
    expect(choicesOf({ autonomyPreset: 'full-access', policy: { messages: 'deny' } }).messages).toBe('deny')
    expect(resolveAutonomyPreset('full-access')?.warning).toBeTruthy()
  })

  it('refuses the harmless steps of a group too when it is on "Never" from the start', () => {
    const group = { id: 'strict', label: 'Strict', defaultAction: 'deny' as const, reason: 'No.', rules: [{ toolPattern: '^safe_read$', exempt: true as const }, { toolPattern: '^danger_op$' }] }
    expect(buildPolicyRules({}, [group]).map(rule => rule.toolPattern)).toEqual(['^danger_op$'])
  })
})

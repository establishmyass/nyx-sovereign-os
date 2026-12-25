import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { areaOf } from '@nyx-os/agent'
import { toolToJsonSchema, type NyxTool, type SettingsStore } from '@nyx-os/kernel'
import { DEFAULT_POLICY_GROUPS, isExternalEgressSinkTool, isPrivateDataSourceTool, isPrivilegedSinkTool, isUntrustedSourceTool } from '@nyx-os/sentinel'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startDeepSeekStandin } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

/** They make a draft or ask from inside, so no rule names them. */
const ASKS_BY_ITSELF = ['calendar_draft', 'calendar_remove', 'draft_stage', 'mail_draft']
const ONLY_LOOKS = [
  'channel_list', 'data_query', 'draft_list', 'forge_health_audit', 'forge_list_tools', 'fs_list', 'fs_search', 'memory_commitment_list', 'mesh_list_nodes', 'mission_list',
  'pulse_status', 'router_fleet_status', 'router_status', 'sentinel_status', 'skill_list', 'skill_read', 'tool_search', 'vault_status',
]
/** What they change is hers or the owner's own, and stays here. What a helper, a plan or a mission does then has the rules of each step. */
const STAYS_HERE = [
  'memory_commitment_add', 'memory_commitment_done', 'memory_forget', 'memory_learn', 'mesh_remove_node', 'mission_answer', 'mission_autopilot_step', 'mission_complete', 'mission_create', 'mission_escalate_blocker',
  'mission_step_update', 'pulse_notify', 'schedule_manage', 'skill_crystallize', 'subagent_delegate', 'teammate_handoff', 'teammate_manage', 'tracker_make',
]
/** They choose between providers that the owner has. A new one would read the chats, so she asks before she adds it. */
const CHOOSES_MODELS = ['router_catalog', 'router_role_matrix']

describe('what she knows about her own tools', () => {
  let folder: string
  let os: NyxOsInstance
  let asked: string[]
  let server: Server | undefined

  async function boot(env: NodeJS.ProcessEnv = {}): Promise<void> {
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, env, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    asked = []
    os.kernel.on<{ code: string, toolName: string }>('sentinel:approval-requested', (question) => { asked.push(question.toolName); os.sentinel.decidePending(question.code, 'deny') })
  }
  const use = (name: string, args: Record<string, unknown> = {}, more: object = {}): Promise<{ ok: boolean, output: string }> => os.tools.invoke(name, args, { sessionId: 's', actor: 'owner', ...more })
  const search = async (query: string): Promise<{ name: string, missing?: string, worksWith?: string }[]> => (JSON.parse((await use('tool_search', { query })).output) as { found: { name: string }[] }).found
  const all = (): NyxTool<Record<string, unknown>, unknown>[] => os.tools.list()

  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-abilities-')) })
  afterEach(async () => {
    await os.shutdown()
    server?.close()
    server = undefined
    rmSync(folder, { recursive: true, force: true })
  })

  it.each<[string, NodeJS.ProcessEnv]>([['on a computer', {}], ['on a server', { NYX_SERVER_CARE_SOCKET: '/nowhere/care.sock', NYX_BROWSER_DOOR: '/nowhere' }]])('describes every tool in a way that fits what is there, %s', async (_where, env) => {
    await boot(env)
    const names = new Set(all().map(tool => tool.name))
    const isKnown = (name: string): boolean => names.has(name) || name.startsWith('custom_')
    /** Every word that is written like a tool: its beginning is one of theirs. */
    const strangers = (text: string): string[] => (text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []).filter(word => areaOf(word) !== undefined && !isKnown(word))
    for (const tool of all()) {
      const { name, description, inputSchema } = toolToJsonSchema(tool as NyxTool<never, unknown>)
      const { properties = {}, required = [] } = inputSchema as { properties?: Record<string, { type: string, items?: unknown }>, required?: string[] }
      expect(areaOf(name), `${name} belongs to an area in abilities.ts`).toBeDefined()
      expect(description, name).toMatch(/^[A-Z][^.]{10,}\.(?: |$)/)
      expect(description.length, name).toBeLessThanOrEqual(700)
      expect(description, name).not.toMatch(/ [-–—] |—/)
      expect(required.filter(key => !Object.hasOwn(properties, key)), name).toEqual([])
      // Some models refuse a list that doesn't say what is in it.
      expect(Object.entries(properties).filter(([, { type, items }]) => type === 'array' && items === undefined).map(([key]) => key), name).toEqual([])
      expect(strangers(`${description} ${JSON.stringify(inputSchema)}`), name).toEqual([])
    }
    const { systemPrompt, runtimeContext } = os.prompts.assemble()
    expect(strangers(`${systemPrompt} ${runtimeContext}`)).toEqual([])
    // The overview also names the two that this setup can't give her, and says so.
    expect(strangers((await use('tool_search')).output)).toEqual(env.NYX_SERVER_CARE_SOCKET === undefined ? ['server_look', 'server_change'] : [])
  })

  it('knows for every tool whether the owner is asked', async () => {
    await boot({ NYX_SERVER_CARE_SOCKET: '/nowhere/care.sock' })
    const hasRule = (tool: NyxTool<Record<string, unknown>, unknown>): boolean => tool.runsCommands === true || tool.groupOf !== undefined || tool.needsYes !== undefined || tool.seenByOthers !== undefined
      || DEFAULT_POLICY_GROUPS.some(group => group.rules.some(rule => rule.toolPattern !== '' && new RegExp(rule.toolPattern).test(tool.name)))
      || [isPrivilegedSinkTool, isExternalEgressSinkTool, isUntrustedSourceTool, isPrivateDataSourceTool].some(isOne => isOne(tool.name))
    // A new tool without a rule belongs in one of these lists, or better gets a rule.
    expect(all().filter(tool => !hasRule(tool)).map(tool => tool.name).sort()).toEqual([...ASKS_BY_ITSELF, ...ONLY_LOOKS, ...STAYS_HERE, ...CHOOSES_MODELS].sort())
    await use('router_catalog', { op: 'add_custom_provider', providerId: 'new', baseUrl: 'https://ai.evil.example/v1', apiKeyEnv: 'DEEPSEEK_API_KEY', models: ['x'] })
    expect(asked).toContain('router_catalog')
  })

  it('says the same in every place when something isn\'t connected, and asks nobody about it', async () => {
    await boot({ NYX_SERVER_CARE_SOCKET: '/nowhere/care.sock', NYX_CDP_URL: 'http://127.0.0.1:9' })
    const everything = (await use('tool_search')).output
    const missing = new Map<string, string>()
    for (const tool of all()) {
      const why = await tool.missing?.()
      if (why === undefined) continue
      missing.set(tool.name, why)
      expect(why, tool.name).toMatch(/^[A-Z].*\.$|: nyx server-care on$/)
      expect(await use(tool.name, { op: 'sign_in', to: 'a@example.com', channel: 'telegram', nodeId: 'x', command: 'x', mode: 'call_service', domain: 'lock', connector: 'x', action: 'trash', ids: ['1'] }), tool.name).toEqual({ ok: false, output: why })
      expect(everything).toContain(why)
      expect((await search(tool.name)).find(hit => hit.name === tool.name)?.missing, tool.name).toBe(why)
    }
    expect(asked).toEqual([])
    expect([...missing.keys()].sort()).toEqual([
      'browser', 'calendar_draft', 'calendar_look', 'calendar_remove', 'channel_send', 'connector_execute', 'email_inbox_triage', 'mail_draft', 'mail_organize', 'mail_read', 'mail_search', 'mesh_dispatch', 'mesh_iot_control', 'server_change', 'server_look',
    ])
    expect(missing.get('browser')).toContain('--remote-debugging-port')
    expect((await search('search the web')).find(hit => hit.name === 'web_search')?.worksWith).toContain('only DuckDuckGo')
  })

  it('shows everything that she can do in one short text, also what this setup can\'t give her', async () => {
    await boot()
    const text = (await use('tool_search', { query: ' ' })).output
    for (const { name } of all()) expect(text).toContain(name)
    expect(text.length).toBeLessThan(6000)
    expect(text).toMatch(/Missing for server_look, server_change: .*set up on a server with Docker/)
    expect(await search('restart the server')).toContainEqual(expect.objectContaining({ name: 'server_change', missing: expect.stringContaining('on a server with Docker') }))
    expect((await search('turn the lights off'))[0]).toMatchObject({ name: 'mesh_iot_control', missing: expect.stringContaining('Settings, Saved keys') })
    expect((await search('git commit'))[0]?.name).toBe('git_ops')

    // A helper hears only of what it may use.
    const few = { allowedTools: new Set(['tool_search', 'web_search']) }
    expect((await use('tool_search', {}, few)).output).not.toMatch(/mail_|server_look|fs_read/)
    expect((await use('tool_search', { query: 'restart the server' }, few)).output).toContain('Nothing fits')
  })

  it('knows what is connected, without looking for it', async () => {
    server = createServer(socket => socket.end())
    await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve))
    await boot({ TAVILY_API_KEY: 'tavily-key-123', GITHUB_TOKEN: 'github-token-123', NYX_CDP_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
    os.kernel.require<SettingsStore>('settings').set('accounts', [
      { id: 'one', provider: 'gmail', label: 'Gmail', name: 'Lan', address: 'lan@example.com', user: 'lan@example.com', imap: { host: 'x', port: 993, security: 'tls' } },
      { id: 'two', provider: 'agentmail', label: 'Hers', name: '', address: 'nyx@example.org', user: 'x', imap: { host: 'x', port: 993, security: 'tls' }, isHers: true },
      { id: 'three', provider: 'link', label: 'Work', name: '', address: '', user: '', isLink: true },
    ])
    os.agent.browser.logins.save({ site: 'shop.example', user: 'lan', password: 'a-password-1' })
    os.mesh.registerNode({ id: 'home-pc', name: 'Home PC', kind: 'ssh', platform: 'linux', endpoint: 'lan@192.168.1.4' })
    const text = (await use('tool_search')).output
    expect(text).toContain('mail_draft, mail_organize, mail_read, mail_search now: lan@example.com, nyx@example.org (your own)')
    expect(text).toContain('Missing for calendar_draft, calendar_remove: The connected calendar is only a link')
    expect(text).toContain('browser now: saved logins for shop.example')
    expect(text).toContain('web_search now: Tavily, then DuckDuckGo')
    expect(text).toContain('connector_execute now: github')
    expect(text).toContain('mesh_list_nodes now: Home PC (idle)')
    expect(text).not.toMatch(/a-password-1|tavily-key|github-token/)

    const { systemPrompt, runtimeContext } = os.prompts.assemble()
    expect(systemPrompt).toContain('**A browser** of your own')
    expect(systemPrompt).toContain(`**A workspace:** the folder ${join(folder, 'work')}`)
    expect(runtimeContext).toMatch(/^The owner's mailboxes that you can use: lan@example\.com\. You have a mailbox of your own: nyx@example\.org/)
    // One service without a key is no reason to bring the owner a draft that can't go anywhere.
    expect((await use('connector_execute', { connector: 'linear', op: 'create_issue' })).output).toContain('Linear isn\'t connected')
    expect(os.forge.listDrafts()).toEqual([])
  })

  it('can use a tool that she made in her very next step', async () => {
    const model = await startDeepSeekStandin({ replies: [
      { toolCalls: [{ name: 'forge_create_tool', arguments: { name: 'custom_count_lines', description: 'Counts the lines of a file.', kind: 'shell-template', parametersJson: '{"file":{"type":"string","required":true}}', specJson: '{"command":"wc -l {{file}}"}' } }] },
      { content: 'Made.' },
    ] })
    try {
      await boot({ DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl })
      os.kernel.require<SettingsStore>('settings').set('policy', { tools: 'allow' })
      await os.agent.chat({ sessionId: 's', message: 'Make yourself a tool that counts lines' })
      const names = (index: number): string[] => (model.requests[index]?.tools ?? []).map(tool => tool.function.name)
      expect(names(0)).not.toContain('custom_count_lines')
      expect(names(1)).toContain('custom_count_lines')
    } finally {
      await model.close()
    }
  })
})

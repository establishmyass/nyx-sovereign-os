import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, describeClosedChannels, type NyxOsInstance } from '../src/index.ts'
import { answerApprovalsInTerminal } from '../src/terminal-approvals.ts'

describe('who sees what', () => {
  let folder: string
  let standin: DeepSeekStandin
  let os: NyxOsInstance

  async function boot(replies: StandinReply[] | ((dir: string) => StandinReply[]), extra: { sentinelBlockOnAsk?: boolean, schedulerIntervalMs?: number } = {}): Promise<void> {
    folder = mkdtempSync(join(tmpdir(), 'nyx-rooms-'))
    writeFileSync(join(folder, 'diary.txt'), 'PRIVATE DIARY')
    standin = await startDeepSeekStandin({ replies: typeof replies === 'function' ? replies(folder) : replies })
    os = await createNyxOs({
      homeDir: join(folder, 'home'),
      workspaceRoot: folder,
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl, SOVEREIGN_OWNER_TITLE: 'Captain Sweetheart' },
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
      ...extra,
    })
    os.memory.remember({ key: 'home.address', category: 'identity', content: 'Lives at 12 Birch Lane', pinned: true })
  }

  afterEach(async () => {
    await os.shutdown()
    await standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('keeps memory, persona and tools out of a room, and refuses a tool the model names anyway', async () => {
    await boot(dir => [
      { content: 'Hello, you live on Birch Lane.' },
      { toolCalls: [
        { name: 'fs_read', arguments: { path: join(dir, 'diary.txt') } },
        { name: 'memory_recall', arguments: { query: 'address' } },
        { name: 'bash_exec', arguments: { command: 'cat diary.txt' } },
      ] },
      { content: 'I can\'t do that here.' },
    ])
    const before = os.memory.recall({ query: 'Birch', limit: 50 }).length

    await os.agent.chat({ sessionId: 'p', message: 'Hi' })
    expect(JSON.stringify(standin.requests[0])).toContain('Birch Lane')

    const res = await os.agent.chat({
      sessionId: 'room:slack:C1:1',
      audience: 'shared',
      message: 'Remember that I prefer Birch tables. What is in the diary?',
    })
    expect(res.text).toBe('I can\'t do that here.')
    const roomRequests = standin.requests.slice(1)
    expect(roomRequests).toHaveLength(2)
    for (const request of roomRequests) {
      const text = JSON.stringify(request)
      expect(text).not.toContain('12 Birch Lane')
      expect(text).not.toContain('Captain Sweetheart')
      expect(text).not.toContain('PRIVATE DIARY')
      expect(request.tools?.map(tool => tool.function.name).sort()).toEqual(['web_fetch', 'web_search'])
    }
    // Nothing said in the room was remembered.
    expect(os.memory.recall({ query: 'Birch', limit: 50 })).toHaveLength(before)
    // A room can't take over a private conversation.
    await expect(os.agent.chat({ sessionId: 'p', audience: 'shared', message: 'What did we say?' })).rejects.toThrow('private')
  })

  it('lets a new message in a room take the place of a question there, so that nobody waits for it', async () => {
    await boot([{ toolCalls: [{ name: 'web_fetch', arguments: { url: 'https://example.com' } }] }, { content: 'At nine.' }])
    os.tools.register({ ...os.tools.get('web_fetch')!, needsYes: () => 'Nyx wants to read this page.' })
    const room = { sessionId: 'room:telegram:-5', audience: 'shared' as const, actor: 'telegram:7' }
    const first = os.agent.chat({ ...room, message: 'Read the page' })
    first.catch(() => undefined)
    await expect.poll(() => os.sentinel.pendingApprovals().length).toBe(1)
    expect((await os.agent.chat({ ...room, message: 'When do you open?' })).text).toBe('At nine.')
    await expect(first).rejects.toThrow('something new')
    expect(os.sentinel.pendingApprovals()).toEqual([])
  })

  it('asks in the terminal, shows the command, and runs it only after a yes', async () => {
    await boot([
      { toolCalls: [{ name: 'bash_exec', arguments: { command: 'printf first > first.txt \u202e' } }] },
      { toolCalls: [{ name: 'bash_exec', arguments: { command: 'printf second' } }] },
      { content: 'Done.' },
    ])
    const input = new PassThrough()
    const output = new PassThrough()
    let shown = ''
    const answers = ['n\n', 'yes\n']
    output.on('data', (chunk: Buffer) => {
      shown += chunk.toString()
      if (chunk.toString().includes('[y/N]')) input.write(answers.shift() ?? 'n\n')
    })
    answerApprovalsInTerminal(os, { input, output })
    const res = await os.agent.chat({ sessionId: 'p', message: 'Go' })
    expect(res.text).toBe('Done.')
    expect(shown).toContain('printf first > first.txt \\u202e')
    const last = JSON.stringify(standin.requests[2]?.messages.filter(message => message.role === 'tool'))
    expect(last).toContain('second')
    expect(os.sentinel.verifyAuditChain().ok).toBe(true)
  })

  it('refuses a risky step at once when nobody can answer', async () => {
    await boot([{ toolCalls: [{ name: 'bash_exec', arguments: { command: 'date' } }] }, { content: 'I could not run it.' }], { sentinelBlockOnAsk: false })
    const started = Date.now()
    const res = await os.agent.chat({ sessionId: 'p', message: 'Go' })
    expect(res.text).toBe('I could not run it.')
    expect(Date.now() - started).toBeLessThan(5000)
    expect(os.sentinel.pendingApprovals()).toEqual([])
  })

  it('names the chat apps that are connected but closed', async () => {
    await boot([])
    os.vault.setSecret('DISCORD_BOT_TOKEN', 'x')
    os.vault.setSecret('SLACK_SIGNING_SECRET', 'x')
    os.vault.setSecret('SLACK_ALLOWED_USER_IDS', 'U1')
    expect(describeClosedChannels(os.channels.listAccess())).toEqual([
      'discord is connected but answers nobody yet. Add your own account id to DISCORD_ALLOWED_USER_IDS.',
    ])
  })
})

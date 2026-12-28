import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ReceivedFiles } from '@nyx-os/agent'
import { isPrivateDataSourceTool } from '@nyx-os/sentinel'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

const PHOTO = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 1, 2, 3])
const TABLE = 'name,blood\nSam,zero negative since birth\n'

describe('files that the owner attaches', () => {
  let folder: string
  let standin: DeepSeekStandin
  let os: NyxOsInstance

  async function boot(replies: StandinReply[]): Promise<void> {
    standin = await startDeepSeekStandin({ replies })
    os = await createNyxOs({
      homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, authToken: 'file-token-0123456789',
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl },
      enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0,
    })
    await os.listen()
  }
  async function say(text: string, more: object = {}): Promise<void> {
    const headers = { authorization: 'Bearer file-token-0123456789' }
    const { runId } = await (await fetch(`${os.http.baseUrl}/api/messages`, { method: 'POST', headers, body: JSON.stringify({ text, sessionId: 's', ...more }) })).json() as { runId: string }
    await (await fetch(`${os.http.baseUrl}/api/runs/stream?id=${runId}`, { headers })).text()
  }
  const toolsOf = (index: number): string[] => (standin.requests[index]?.tools ?? []).map(tool => tool.function.name)
  const seen = (index: number): string => JSON.stringify(standin.requests[index]?.messages)

  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-attached-')) })
  afterEach(async () => {
    await os?.shutdown()
    await standin?.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('show her no key that stands in them, but she can work with it', async () => {
    const key = `ghp_${'A1b2C3d4E5'.repeat(4).slice(0, 36)}`
    await boot([{ content: 'I see a key in it.' }])
    await say('What is this?', { attachments: [{ kind: 'document', mimeType: 'text/plain', filename: 'notes.txt', dataBase64: Buffer.from(`Deploy with ${key}\nEnd`).toString('base64') }] })
    expect(seen(0)).toMatch(/Deploy with (ghp_)?…\[hidden, \d+ characters; write \{\{hidden:[0-9a-f]{10}\}\}/)
    expect(seen(0)).not.toContain(key)
    const sign = /\{\{hidden:[0-9a-f]{10}\}\}/.exec(seen(0))![0]
    const step = os.tools.invoke('bash_exec', { command: `printf %s '${sign}' | wc -c` }, { sessionId: 's', actor: 'owner' })
    // A file can come from anyone, so she asks before a command. The question shows the sign and says what it stands for.
    for (let i = 0; i < 400 && os.sentinel.pendingApprovals().length === 0; i += 1) await new Promise(end => setTimeout(end, 5))
    const [question] = os.sentinel.pendingApprovals()
    expect(question?.detail).toContain(sign)
    expect(question?.detail).toMatch(/a key hidden from the model/)
    expect(question?.detail).not.toContain(key)
    os.sentinel.decidePending(question?.code ?? '', 'approve')
    expect((await step).output).toContain('40')
  })

  it('upgrades received files, preserves retention and prevents cross-session substitutions', async () => {
    await boot([])
    const storage = join(folder, 'old-files')
    const old = new ReceivedFiles(storage)
    old.keep('a', 'personal.csv', Buffer.from(TABLE))
    const first = readdirSync(storage)[0] as string
    old.keep('b', 'photo.png', PHOTO)
    const second = readdirSync(storage).find(name => name !== first) as string
    const before = Date.now() - 86_400_000
    utimesSync(join(storage, first), new Date(before), new Date(before))
    const secure = new ReceivedFiles(storage, os.vault)
    expect(secure.list('a')).toEqual([{ name: 'personal.csv', size: Buffer.byteLength(TABLE), number: 1 }])
    expect(secure.read('a', 1).toString()).toBe(TABLE)
    expect(secure.read('b', 1)).toEqual(PHOTO)
    const path = join(storage, first)
    expect(readdirSync(path).sort()).toEqual(['1.meta', '1.sealed'])
    expect(Math.abs(statSync(path).mtimeMs - before)).toBeLessThan(2)
    expect(readFileSync(join(path, '1.meta'), 'utf8')).not.toContain('personal.csv')
    writeFileSync(join(path, '1.sealed'), readFileSync(join(storage, second, '1.sealed')))
    expect(() => secure.read('a', 1)).toThrow(/authenticate/)
    writeFileSync(join(path, '1.meta'), readFileSync(join(storage, second, '1.meta')))
    expect(() => secure.list('a')).toThrow(/authenticate/)
  })

  it('get into the workspace as they are, when she wants to work on them', async () => {
    await boot([
      { content: 'Hi.' },
      { toolCalls: [{ name: 'attached_file', arguments: { number: 2 } }] },
      { toolCalls: [{ name: 'attached_file', arguments: { number: 1 } }, { name: 'attached_file', arguments: { number: 9 } }] },
      { content: 'Done.' },
      { content: 'Once more.' },
    ])
    await say('Hi')
    expect(toolsOf(0)).not.toContain('attached_file')
    await say('Make it smaller', { attachments: [
      { kind: 'document', mimeType: 'text/csv', filename: '../../blood "group".csv', dataBase64: Buffer.from(TABLE).toString('base64') },
      { kind: 'image', mimeType: 'image/png', dataBase64: PHOTO.toString('base64') },
    ] })
    expect(toolsOf(1)).toContain('attached_file')
    expect(seen(1)).toContain('They attached \\"../../blood group .csv\\" (41 bytes)')
    const work = join(folder, 'work')
    expect(seen(2)).toContain(`\\"size\\":${PHOTO.length}`)
    const saved = readdirSync(join(work, 'attached')).sort()
    expect(saved).toHaveLength(2)
    expect(readFileSync(join(work, 'attached', saved.find(name => name.endsWith('.png')) ?? ''))).toEqual(PHOTO)
    expect(readFileSync(join(work, 'attached', saved.find(name => name.endsWith('.csv')) ?? ''), 'utf8')).toBe(TABLE)
    expect(seen(3)).toContain('The files of this chat: 1 is')
    // It may hold orders of somebody else, and it is the owner's own business.
    expect(os.sentinel.hasOutsideText('s')).toBe(true)
    expect(['attached_document', 'attached_file'].every(isPrivateDataSourceTool)).toBe(true)

    // A changed message still has its files.
    const mine = os.agent.listMessages('s').findLast(message => message.role === 'user')
    await say('Make it bigger', { replaces: mine?.id })
    expect(seen(4)).toContain('Make it bigger')
    expect(seen(4)).toContain('and the number 1')

    expect(readdirSync(join(folder, 'home', 'received'))).toHaveLength(1)
    os.agent.deleteSession('s')
    expect(readdirSync(join(folder, 'home', 'received'))).toHaveLength(0)
  })

  it('come back to the owner as a card, and only from the workspace', async () => {
    await boot([])
    const show = async (path: string): Promise<{ ok: boolean, output: string }> => os.tools.invoke('file_show', { path }, { sessionId: 's', actor: 'agent' })
    mkdirSync(join(folder, 'work', 'done'), { recursive: true })
    writeFileSync(join(folder, 'work', 'done', 'truck.png'), PHOTO)
    for (const path of ['done/truck.png', join(folder, 'work', 'done', 'truck.png')]) expect(await show(path), path).toMatchObject({ ok: true, output: expect.stringContaining('"file":"done/truck.png","name":"truck.png","size":9') })
    for (const path of ['', '../home/settings.json', '/etc/passwd', 'done', 'gone.txt']) expect((await show(path)).ok, path).toBe(false)
  })

  it('stay for a month', () => {
    const received = new ReceivedFiles(join(folder, 'received'))
    expect(received.keep('old', 'a.txt', Buffer.from('a'))).toEqual({ number: 1, name: 'a.txt', size: 1 })
    const [chat = ''] = readdirSync(join(folder, 'received'))
    received.keep('new', 'b.txt', Buffer.from('b'))
    expect(received.keep('new', 'c.txt', Buffer.from('c')).number).toBe(2)
    const before = (Date.now() - 31 * 24 * 60 * 60 * 1000) / 1000
    utimesSync(join(folder, 'received', chat), before, before)
    const again = new ReceivedFiles(join(folder, 'received'))
    expect(again.list('old')).toEqual([])
    expect(existsSync(join(folder, 'received', chat))).toBe(false)
    expect(again.read('new', 2).toString()).toBe('c')
  })
})

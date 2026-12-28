import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('what may be carried into the next question', () => {
  let folder: string
  let os: NyxOsInstance
  let model: DeepSeekStandin
  const replies: StandinReply[] = []
  const start = async (): Promise<void> => {
    os = await createNyxOs({
      homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, authToken: 'test-app-123456789',
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl },
      enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0,
    })
    await os.listen()
  }
  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-remember-'))
    replies.length = 0
    model = await startDeepSeekStandin({ replies: () => replies.shift() ?? { content: 'All right.' } })
    await start()
  })
  afterEach(async () => {
    await os.shutdown()
    await model.close()
    rmSync(folder, { recursive: true, force: true })
  })
  const post = async (path: string, body: object): Promise<any> => (await fetch(os.http.baseUrl + path, {
    method: 'POST', headers: { authorization: 'Bearer test-app-123456789' }, body: JSON.stringify(body),
  })).json()
  const ask = async (message: string, sessionId = 'app-chat'): Promise<string> => {
    await os.agent.chat({ sessionId, message, actor: 'web-app:Phone' })
    return JSON.stringify(model.requests.at(-1)?.messages)
  }
  const save = async (content: string, extra: object = {}): Promise<string> => (await post('/api/memories/save', { content, ...extra })).memory.id

  it('rechecks the source after deletion and restart without changing the words of the owner', async () => {
    const id = await save('Parcel address: 20 Alder Street')
    await save('Parcel locker closes at 8.')
    expect(await ask('Where should my parcel go?')).toContain('20 Alder Street')
    await post('/api/memories/forget', { id })
    await post('/api/versions/forget', { kind: 'memory', id })
    await os.shutdown()
    await start()
    const next = await ask('Tell me a joke')
    expect(next).not.toContain('20 Alder Street')
    expect(next).toContain('Where should my parcel go?')
    expect(next).toContain('Parcel locker closes at 8.')
    expect(JSON.stringify(os.agent.listMessages('app-chat'))).not.toContain('20 Alder Street')
  })

  it('drops outdated versions, a change of audience and notes without a traceable source', async () => {
    const id = await save('Parcel address: 20 Alder Street')
    const question = 'Where should my parcel go?'
    expect(await ask(question)).toContain('20 Alder Street')
    await save('Parcel address: 10 Linden Street', { id })
    const changed = await ask('My parcel again?')
    expect(changed).toContain('10 Linden Street')
    expect(changed).not.toContain('20 Alder Street')
    await save('Parcel address: 10 Linden Street', { id, scope: 'private:Alex' })
    expect(await ask('My next parcel?')).not.toContain('10 Linden Street')
    await os.shutdown()
    const db = new DatabaseSync(join(folder, 'home', 'state', 'agent.sqlite'))
    // The previous release stored unlabelled text beside the question and in compressed notes.
    db.exec(`ALTER TABLE messages DROP COLUMN context_refs`)
    db.exec(`UPDATE messages SET context = '- Secret from old context' WHERE id = 1`)
    db.exec(`INSERT INTO context_notes (session_id, from_id, up_to, parts_json, text, created_at) VALUES ('app-chat', 1, 2, '[[1,2]]', 'Secret from old note', 1)`)
    db.close()
    await start()
    const after = await ask('What did I ask?')
    expect(after).toContain(question)
    expect(after).not.toMatch(/Secret from old|Alder Street|Linden Street/)
  })

  it('rechecks a folded note and the answer it came from while preserving the original transcript', async () => {
    const id = await save('Parcel address: 20 Alder Street')
    replies.push({ content: '20 Alder Street. ' + 'Confirm delivery. '.repeat(300) })
    await ask('Where should my parcel go?')
    replies.push({ toolCalls: [{ name: 'context_fold', arguments: { from: 1, to: 2, note: 'Use 20 Alder Street.' } }] })
    const folded = await ask('Put that aside.')
    expect(folded).toContain('Your own notes')
    expect(folded).toContain('Use 20 Alder Street.')
    await post('/api/memories/forget', { id })
    await os.shutdown()
    await start()
    const next = await ask('Tell me a joke.')
    expect(next).toContain('Where should my parcel go?')
    expect(next).not.toContain('20 Alder Street')
    expect(os.agent.listMessages('app-chat').some(row => row.content.startsWith('20 Alder Street'))).toBe(true)
  })

  it('stops replaying an explicit memory lookup, search hit or echo after withdrawal', async () => {
    const id = await save('Parcel address: 20 Alder Street')
    replies.push({ toolCalls: [{ name: 'memory_recall', arguments: { query: 'parcel' } }] }, { content: 'Use 20 Alder Street.' })
    expect(await ask('What was the destination?')).toContain('20 Alder Street')
    const answer = os.agent.listMessages('app-chat').at(-1)?.id
    await post('/api/memories/forget', { id })
    replies.push({ toolCalls: [{ name: 'memory_recall', arguments: { number: answer } }, { name: 'memory_recall', arguments: { where: 'chats', query: 'Alder' } }] })
    expect(await ask('Tell me a joke.')).not.toContain('20 Alder Street')
    expect(model.refusals).toEqual([])
  })

  it('looks past tool calls when learning from an answer and never widens a missing condition', async () => {
    replies.push({ toolCalls: [{ name: 'fs_list', arguments: { path: '.' } }] }, { content: 'Forty dollars.' })
    await ask('What does the invoice say?')
    const body = { sessionId: 'app-chat', messageId: os.agent.listMessages('app-chat').at(-1)?.id, always: false, rule: 'Give the due date first.' }
    const saved = await post('/api/learned/correct', body)
    expect(saved.item.fits).toBe('What does the invoice say?')
    expect(await ask('Tell me a joke')).not.toContain(body.rule)
    expect(await ask('What date is it?')).not.toContain(body.rule)
    expect(await ask('Another invoice?')).toContain(body.rule)
    expect(await ask('Tell me a joke')).not.toContain(body.rule)
    await post('/api/learned/switch', { id: saved.item.id, on: false })
    expect(await ask('Another invoice?')).not.toContain(body.rule)
    expect(await post('/api/learned/correct', { ...body, messageId: 99999, rule: 'Never global.' })).toMatchObject({ ok: false })
    expect(os.memory.learned.always()).toEqual([])
  })

  const ingest = (filename: string, value: string, more: object = {}): Promise<any> => post('/api/memories/document', {
    filename, dataBase64: Buffer.from(value).toString('base64'), ...more,
  })
  it('keeps separate documents, the last character, and exactly the new parts on an explicit replacement', async () => {
    const doc = await ingest('合同.csv', 'a'.repeat(19_000) + '终点📃LastMarker')
    expect(doc).toMatchObject({ ok: true, chunksStored: 13, chars: 19_013, coverage: 100 })
    const other = await ingest('病历.csv', 'Other record')
    const second = await ingest('合同.csv', 'Second contract')
    expect(new Set([doc.documentId, other.documentId, second.documentId]).size).toBe(3)
    expect(os.memory.listRecent(100).some(item => item.content.endsWith('终点📃LastMarker'))).toBe(true)
    const preview = await ingest('合同.csv', 'New contract', { preview: true })
    expect(preview.previous.map((item: any) => item.documentId).sort()).toEqual([doc.documentId, second.documentId].sort())
    expect(os.memory.listRecent(100)).toHaveLength(15)
    expect(await ingest('合同.csv', 'New contract', { replaceId: doc.documentId })).toMatchObject({ documentId: doc.documentId, chunksStored: 1 })
    const kept = os.memory.listRecent(100).map(({ content }) => content)
    expect(kept).toHaveLength(3)
    expect(kept.join(' ')).toMatch(/Other record/)
    expect(kept.join(' ')).toMatch(/Second contract/)
    expect(kept.join(' ')).not.toContain('LastMarker')
  })

  it('keeps new imports private and requires explicit consent to update a legacy shared copy', async () => {
    const { documentId } = await ingest('ledger.csv', 'first entry')
    const item = os.memory.listRecent(1)[0]!
    expect(item.scope).toEqual('private:primary')
    os.memory.remember({ id: item.id, content: item.content, source: item.source, category: item.category, scope: 'shared' }, { by: 'owner' })
    expect((await ingest('ledger.csv', 'second entry', { preview: true })).previous).toMatchObject([{ documentId, shared: true }])
    expect(await ingest('ledger.csv', 'second entry', { replaceId: documentId })).toMatchObject({ ok: false })
    expect(os.memory.read(item.id)?.content).toContain('first entry')
    expect(await ingest('ledger.csv', 'second entry', { replaceId: documentId, allowSharedReplacement: true })).toMatchObject({ chunksStored: 1 })
    expect(os.memory.read(item.id)).toMatchObject({ scope: 'shared', content: expect.stringContaining('second entry') })
  })

  it('rolls back changes to earlier parts and indexes if a late write fails', async () => {
    const doc = await ingest('合同.csv', 'Old marker')
    const db = new DatabaseSync(join(folder, 'home', 'state', 'memory.sqlite'))
    db.exec("CREATE TRIGGER fail_write BEFORE INSERT ON memories WHEN new.key LIKE 'kb:doc:%:2@private:primary' BEGIN SELECT RAISE(ABORT, 'write failed'); END")
    db.close()
    expect(await ingest('合同.csv', 'New marker'.repeat(160), { replaceId: doc.documentId })).toMatchObject({ ok: false })
    await os.shutdown()
    await start()
    expect(os.memory.listRecent(100).map(item => item.content)).toEqual([expect.stringContaining('Old marker')])
  })

  it('rejects an over-limit or invalid document before replacing any part', async () => {
    const doc = await ingest('合同.csv', 'Before')
    expect(await ingest('合同.csv', 'x'.repeat(700_000), { replaceId: doc.documentId })).toMatchObject({ ok: false, error: expect.stringMatching(/0%/) })
    expect(await ingest('合同.csv', 'x'.repeat(1500) + ' sk-1234567890abcdef1234567890abcdef', { replaceId: doc.documentId })).toMatchObject({ ok: false })
    expect(os.memory.listRecent(100).map(item => item.content)).toEqual([expect.stringContaining('Before')])
    expect(await post('/api/memories/import', { lines: ['abc'.repeat(1000)] })).toMatchObject({ ok: false })
  })
})

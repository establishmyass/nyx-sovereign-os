import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('the library', () => {
  let folder: string
  let home: string
  let work: string
  let standin: DeepSeekStandin
  let os: NyxOsInstance

  const headers = { authorization: 'Bearer app-token-0123456789' }
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  const post = async (path: string, body: object = {}): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()
  const use = async (tool: string, args: object, sessionId = 's'): Promise<any> => {
    const { output, ok } = await os.tools.invoke(tool, args as Record<string, unknown>, { sessionId, actor: 'owner' })
    try { return JSON.parse(output.replace(/^<<<SPOTLIGHT.*?>>>\n|\n<<<END_SPOTLIGHT.*$/gs, '')) } catch { return { ok, error: output } }
  }
  const boot = async (replies: StandinReply[] = []): Promise<void> => {
    standin = await startDeepSeekStandin({ replies })
    os = await createNyxOs({ homeDir: home, workspaceRoot: work, port: 0, authToken: 'app-token-0123456789', env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, dreamIntervalMs: 0 })
    await os.listen()
  }

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-library-'))
    home = join(folder, 'home')
    work = join(folder, 'work')
    mkdirSync(work)
  })
  afterEach(async () => {
    await os.shutdown()
    await standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('keeps a page for the owner alone, until they share it and until they stop', async () => {
    await boot()
    const { id, link } = await use('artifact_publish', { title: 'Trip to Hue', kind: 'markdown-report', content: '# Trip\n\n- **Day 1**: the citadel <script>x</script>\n\n| What | Cost |\n|---|---|\n| Train | $30 |' })
    expect(link).toBe(`/library?open=${id}`)
    const view = await fetch(`${os.http.baseUrl}/api/library/view?id=${id}`, { headers })
    const html = await view.text()
    expect(html).toContain('<strong>Day 1</strong>')
    expect(html).toContain('<td class="n">$30</td>')
    expect(html).toContain('&lt;script&gt;x')
    expect(view.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts; default-src 'none'/)
    // Without a sign-in there is nothing.
    expect((await fetch(`${os.http.baseUrl}/api/library/view?id=${id}`, { redirect: 'manual' })).status).not.toBe(200)
    expect((await fetch(`${os.http.baseUrl}/share/${id}`)).status).toBe(403)

    const { link: shared } = await post('/api/library/share', { id, hours: 24 })
    expect((await fetch(shared)).status).toBe(200)
    expect((await fetch(shared.replace(id, 'art_other'))).status).toBe(403)
    expect((await get('/api/library')).items[0].sharedUntil).toBeGreaterThan(Date.now())
    await post('/api/library/stop-sharing', { id })
    expect((await fetch(shared)).status).toBe(403)
    const { link: again } = await post('/api/library/share', { id, hours: 24 })
    expect((await fetch(again)).status).toBe(200)
    expect((await fetch(shared)).status).toBe(403)
    await post('/api/library/delete', { id })
    expect((await fetch(again)).status).toBe(403)
    expect(readdirSync(join(home, 'artifacts'))).toEqual([])
  })

  it('asks before she makes a link for others', async () => {
    await boot()
    const { id } = await use('artifact_publish', { title: 'Plan', kind: 'markdown-report', content: 'Hi' })
    const waiting = use('library_share', { id })
    for (let i = 0; i < 200 && os.sentinel.pendingApprovals().length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    const [question] = os.sentinel.pendingApprovals()
    expect(question?.reason).toContain('link that anybody can open')
    await post('/api/approvals/decide', { code: question?.code, decision: 'deny' })
    expect(JSON.stringify(await waiting)).not.toContain('/share/')
    expect((await get('/api/library')).items[0].sharedUntil).toBe(0)
  })

  it('changes a page in place, and brings the version before back', async () => {
    await boot()
    const { id } = await use('artifact_publish', { title: 'Menu', kind: 'html-dashboard', content: '<p>Soup</p><p>Rice</p>' })
    expect(await use('artifact_publish', { id, find: 'Soup', replace: 'Pho' })).toMatchObject({ id, version: 2 })
    expect((await use('artifact_publish', { id, find: '<p>', replace: '' })).error).toContain('2 times')
    expect((await use('library_look', { id })).content).toContain('Pho')
    expect((await get(`/api/library/item?id=${id}`)).hasOlder).toBe(true)
    await post('/api/library/undo', { id })
    expect((await use('library_look', { id })).content).toBe('<p>Soup</p><p>Rice</p>')
    expect((await post('/api/library/undo', { id })).ok).toBe(false)
  })

  it('keeps a tracker with the owner, and a page shows its newest rows', async () => {
    await boot()
    const { id } = await use('tracker_make', { title: 'Runs', columns: [{ name: 'Day', type: 'date' }, { name: 'Distance', type: 'number', unit: 'km', total: 'sum' }, { name: 'Felt', type: 'choice', options: ['good'] }], rows: [{ Day: '2026-12-20', Distance: '5,5' }] })
    const { added: [row] } = await use('tracker_change', { id, add: [{ day: '2026-12-22', Distance: 8, Felt: 'good' }] })
    expect((await use('tracker_change', { id, add: [{ Day: '2026-12-23' }, { Speed: 3 }] })).error).toContain('no column "Speed"')
    expect((await use('tracker_change', { id, add: [{ Day: 'yesterday' }] })).error).toContain('is no day')
    const { rows } = await post('/api/library/tracker', { id, change: [{ row, values: { Distance: 9, Felt: '' } }] })
    expect(rows.map((item: any) => item.values)).toEqual([{ Day: '2026-12-20', Distance: 5.5 }, { Day: '2026-12-22', Distance: 9 }])

    // Another name for a column keeps what it holds.
    await use('tracker_change', { id, columns: [{ name: 'Day', type: 'date' }, { name: 'Km', was: 'Distance', type: 'number' }] })
    expect((await use('library_look', { id })).rows[1].values).toEqual({ Day: '2026-12-22', Km: 9 })

    const { id: page } = await use('artifact_publish', { title: 'Dash', kind: 'html-dashboard', content: '<html><head></head><body>x</body></html>', uses: [id] })
    await use('tracker_change', { id, add: [{ Day: '2026-12-24', Km: 1 }] })
    const html = await (await fetch(`${os.http.baseUrl}/api/library/view?id=${page}`, { headers })).text()
    expect(html).toContain('{"Day":"2026-12-24","Km":1}')
    expect(html).toContain('name="viewport"')
    const csv = await fetch(`${os.http.baseUrl}/api/library/download?id=${id}`, { headers })
    expect(csv.headers.get('content-disposition')).toContain('attachment; filename="Runs.csv"')
    expect(await csv.text()).toContain('2026-12-24,1')
  })

  it('tells her which trackers there are, but nobody else', async () => {
    await boot([{ content: 'Added.' }, { content: 'Hello.' }])
    const { id } = await use('tracker_make', { title: 'Spending', columns: ['What'] })
    await os.agent.chat({ sessionId: 'mine', message: 'I bought bread' })
    expect(JSON.stringify(standin.requests[0]?.messages)).toContain(`${id} \\"Spending\\": What`)
    await os.agent.chat({ sessionId: 'room', message: 'Hi', audience: 'shared', actor: 'someone' })
    expect(JSON.stringify(standin.requests[1])).not.toContain('Spending')
  })

  it('gives the owner the files in her workspace, and no others', async () => {
    writeFileSync(join(work, 'Bill für Lan.pdf'), 'pdf')
    writeFileSync(join(work, 'page.html'), '<script>1</script>')
    writeFileSync(join(work, '.secret'), 'x')
    writeFileSync(join(folder, 'outside.txt'), 'x')
    symlinkSync(join(folder, 'outside.txt'), join(work, 'link.txt'))
    await boot()
    expect((await get('/api/library')).files.map((file: any) => file.path).sort()).toEqual(['Bill für Lan.pdf', 'page.html'])
    const file = (path: string): Promise<Response> => fetch(`${os.http.baseUrl}/api/library/file?path=${encodeURIComponent(path)}`, { headers })
    const pdf = await file('Bill für Lan.pdf')
    expect(await pdf.text()).toBe('pdf')
    expect(pdf.headers.get('content-disposition')).toBe('inline; filename="Bill f_r Lan.pdf"; filename*=UTF-8\'\'Bill%20f%C3%BCr%20Lan.pdf')
    // A page in her workspace never runs with the sign-in of this server.
    const page = await file('page.html')
    expect(page.headers.get('content-type')).toBe('application/octet-stream')
    expect(page.headers.get('content-disposition')).toContain('attachment')
    for (const path of ['../outside.txt', join(folder, 'outside.txt'), 'link.txt', '.secret', '.', '']) expect((await file(path)).status).toBe(404)
  })

  it('takes pages from before along, also into another folder', async () => {
    mkdirSync(join(home, 'state'), { recursive: true })
    mkdirSync(join(home, 'artifacts'))
    await boot()
    await os.shutdown()
    const db = new DatabaseSync(join(home, 'state', 'agent.sqlite'))
    db.exec('DROP TABLE artifacts; DROP TABLE library_shares; CREATE TABLE artifacts (id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, file_path TEXT NOT NULL, content_type TEXT NOT NULL, created_at INTEGER NOT NULL)')
    db.prepare('INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?)').run('art_old', 'Old', 'markdown-report', '/somewhere/else/artifacts/art_old.md', 'text/markdown; charset=utf-8', Date.now() - 1000)
    db.close()
    writeFileSync(join(home, 'artifacts', 'art_old.md'), 'From before')
    cpSync(home, join(folder, 'moved'), { recursive: true })
    home = join(folder, 'moved')
    await standin.close()
    await boot()
    const { items: [item] } = await get('/api/library')
    // Its old link could still work somewhere, so it shows as shared.
    expect(item).toMatchObject({ id: 'art_old', title: 'Old' })
    expect(item.sharedUntil).toBeGreaterThan(Date.now())
    expect(await (await fetch(`${os.http.baseUrl}/api/library/view?id=art_old`, { headers })).text()).toContain('From before')
    expect(existsSync(join(home, 'artifacts', 'art_old.md'))).toBe(true)
  })
})

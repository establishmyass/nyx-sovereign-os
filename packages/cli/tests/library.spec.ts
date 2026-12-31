import { cpSync, existsSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
    os = await createNyxOs({ homeDir: home, workspaceRoot: work, port: 0, authToken: 'app-token-0123456789', env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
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

  it('isolates library entries by bot across restarts, including tracker references, edits, links and deletion', async () => {
    await boot()
    const main = 'app-main'
    const one = 'app-with-atlas--main'
    const two = 'app-with-river--main'
    for (const id of ['atlas', 'river']) os.agent.upsertTeammate({ id, name: id, personaPrompt: 'Research.', role: 'companion' })
    const tracker = await use('tracker_make', { title: 'Unlisted payments', columns: ['Payee'], rows: [{ Payee: 'Juniper' }] }, one)
    const make = { title: 'Atlas accounts', content: '<strong>Entries</strong>', kind: 'html-dashboard', uses: [tracker.id] }
    const page = await use('artifact_publish', make, one)
    expect(os.agent.library.render(page.id)?.html).toContain('Juniper')
    expect(os.prompts.assemble().runtimeContext).not.toContain('Unlisted payments')
    expect(os.prompts.assemble({ id: 'atlas', name: 'Atlas', job: 'Research.' }).runtimeContext).toContain('Unlisted payments')
    expect(os.prompts.assemble({ id: 'river', name: 'River', job: 'Research.' }).runtimeContext).not.toContain('Unlisted payments')
    const own = await use('artifact_publish', { title: 'River essay', kind: 'html-dashboard', content: '<p>River</p>' }, two)
    await os.shutdown()
    await standin.close()
    await boot()
    expect((await use('library_look', { id: tracker.id }, one)).rows[0].values.Payee).toBe('Juniper')
    expect((await get('/api/library')).items).toHaveLength(3)
    expect((await get('/api/library/item?id=' + page.id)).item.ownerBot).toEqual('atlas')
    for (const other of [two, main]) {
      const visible = JSON.stringify(await use('library_look', {}, other))
      expect(visible).not.toMatch(/Atlas accounts|Unlisted payments|Juniper/)
      for (const item of [page, tracker]) {
        expect(await use('library_look', { id: item.id }, other)).toMatchObject({ ok: false })
        expect(await use('library_share', { id: item.id }, other)).toMatchObject({ ok: false })
        expect(os.agent.library.shareOf(item.id).until).toBe(0)
        expect(os.agent.library.remove(item.id, 'river')).toBe(false)
      }
      expect(await use('tracker_change', { id: tracker.id, title: 'Other' }, other)).toMatchObject({ ok: false })
      expect(await use('artifact_publish', { id: page.id, content: 'Changed' }, other)).toMatchObject({ ok: false })
      expect(await use('artifact_publish', make, other)).toMatchObject({ ok: false })
    }
    expect(await use('artifact_publish', { id: own.id, uses: [tracker.id] }, two)).toMatchObject({ ok: false })
    expect(os.agent.library.render(own.id)?.html).not.toContain('Juniper')
    expect(os.agent.library.render(page.id)?.html).toContain('Juniper')
    expect((await post('/api/library/delete', { id: tracker.id })).ok).toBe(true)
    expect(os.agent.library.render(page.id)?.html).not.toContain('Juniper')
    expect((await post('/api/library/delete', { id: page.id })).ok).toBe(true)
    expect((await use('library_look', {}, one)).pages).toEqual([])
  })

  it('keeps completed and archived work searchable by task, file and bot without disclosing active work', async () => {
    await boot()
    const results = '/api/library/results'
    expect((await fetch(os.http.baseUrl + results, {method:'POST', body:'{}'})).ok).toBe(false)
    const { goals } = os
    goals.begin({ title:'Unfinished', wish:'private-in-progress' })
    for (let i=0; i<13; i++) {
      const item = goals.begin({title:'Report ' + i, wish:'Quarterly review', files:['history-' + i + '.csv'], helper:i===0?'atlas':''})
      const done = goals.finish(item.id)
      if (!i) goals.review(item.id, done.revision,'archive')
    }
    expect((await post(results)).items).toHaveLength(12)
    expect((await post(results,{offset:12})).items).toHaveLength(1)
    expect((await post(results,{offset:-1})).ok).toBe(false)
    expect((await post(results,{search:'private-in-progress'})).items).toHaveLength(0)
    expect((await post(results,{search:'history-0.csv',bot:''})).items).toHaveLength(0)
    const {items} = await post(results,{bot:'atlas', search:'QUARTERLY'})
    expect(items).toHaveLength(1)
    expect(items[0].archivedAt).toBeGreaterThan(0)
    expect(items[0].files).toEqual(['history-0.csv'])
    goals.review(items[0].id,items[0].revision,'revise','Include December')
    expect((await post(results,{bot:'atlas'})).items).toHaveLength(0)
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

  it('publishes page corrections as one reversible change with no partial writes', async () => {
    await boot()
    const { id } = await use('artifact_publish', { title: 'Report', kind: 'markdown-report', content: 'One and two' })
    const first = {find: 'One', replace: 'A'}
    const read = async () => (await use('library_look', { id })).content
    expect((await use('artifact_publish', { id, edits: [first, first] })).error).toContain('Nothing saved')
    expect(await read()).toBe('One and two')
    expect(await use('artifact_publish', { id, edits: [first, {find: 'two', replace: 'B'}] })).toMatchObject({ id, version: 2 })
    expect(await read()).toBe('A and B')
    await post('/api/library/undo', { id })
    expect(await read()).toBe('One and two')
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

  it('reads numbers the way people write them, and takes nothing away without a yes', async () => {
    await boot()
    const { id } = await use('tracker_make', { title: 'Runs', columns: [{ name: 'Day', type: 'date' }, { name: 'Km', type: 'number', goal: '1.250,5 km' }, 'Note'] })
    const shown = async (): Promise<any[]> => (await get(`/api/library/item?id=${id}`)).rows.map((row: any) => row.values)
    for (const [written, read] of [['0,125', 0.125], ['1,250', 1250], ['$1,250.50', 1250.5], ['1.250.000 đ', 1_250_000], ['12 000', 12_000], ['5 euro', 5], ['50.000 đ', 50_000], ['1’250', 1250], ['-$3', -3], ['3,5 km', 3.5], ['1e3', 1000]] as const) {
      const { rows } = await post('/api/library/tracker', { id, add: [{ Km: written }] })
      expect(rows.at(-1).values.Km, written).toBe(read)
    }
    expect((await post('/api/library/tracker', { id, add: [{ Km: '3 of 5' }] })).ok).toBe(false)
    const { rows: [first], item } = await get(`/api/library/item?id=${id}`)
    expect(item.columns[1].goal).toBe(1250.5)
    await post('/api/library/tracker', { id, change: [{ row: first.row, values: { Note: 'By the river' } }] })

    const columns = [{ name: 'Day', type: 'date' }, { name: 'KM', type: 'number', was: 'km' }, { name: 'Note', type: 'date' }]
    const before = await shown()
    expect(await post('/api/library/tracker', { id, columns })).toMatchObject({ losesCells: 1 })
    expect((await use('tracker_change', { id, columns })).error).toContain('Nothing changed yet')
    expect((await use('tracker_change', { id, columns: [{ name: 'X', was: 'Kilometers' }] })).error).toContain('There is no column "Kilometers"')
    expect(await shown()).toEqual(before)
    expect((await post('/api/library/tracker', { id, columns, loseCells: true })).rows[0].values).toEqual({ KM: 0.125 })
    expect((await post('/api/library/tracker', { id, columns: [{ name: 'KM', type: 'number', goal: 'much' }] })).error).toContain('no goal')

    // A page that shows it is drawn again when a row changes.
    const { id: page } = await use('artifact_publish', { title: 'Mine', kind: 'html-dashboard', content: '<!doctype html><script>first()</script><html><head></head></html>', uses: [id] })
    const { shownAt } = await get(`/api/library/item?id=${page}`)
    await new Promise(resolve => setTimeout(resolve, 5))
    await post('/api/library/tracker', { id, add: [{ KM: 1 }] })
    expect((await get(`/api/library/item?id=${page}`)).shownAt).toBeGreaterThan(shownAt)
    const html = os.agent.library.render(page)?.html ?? ''
    expect(html.indexOf('RTCPeerConnection')).toBeLessThan(html.indexOf('first()'))
  })

  it('tells her which trackers there are, but nobody else', async () => {
    await boot([{ content: 'Added.' }, { content: 'Hello.' }])
    const { id } = await use('tracker_make', { title: 'Spending', columns: ['What'] })
    await os.agent.chat({ sessionId: 'mine', message: 'I bought bread' })
    expect(JSON.stringify(standin.requests[0]?.messages)).toContain(`${id} \\"Spending\\": What`)
    await os.agent.chat({ sessionId: 'room', message: 'Hi', audience: 'shared', actor: 'someone' })
    expect(JSON.stringify(standin.requests[1])).not.toContain('Spending')
  })

  it('gives the owner the files in the workspace, and no others', async () => {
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
    // A page in the workspace never runs with the sign-in of this server.
    const page = await file('page.html')
    expect(page.headers.get('content-type')).toBe('application/octet-stream')
    expect(page.headers.get('content-disposition')).toContain('attachment')
    for (const path of ['../outside.txt', join(folder, 'outside.txt'), 'link.txt', '.secret', '.', '']) expect((await file(path)).status).toBe(404)
  })

  it('binds sealed revisions to their page and version and verifies before rollback', async () => {
    await boot()
    const lib = os.agent.library
    const one = lib.addPage({ title: 'One', kind: 'markdown-report', content: 'sensitive draft' })
    const two = lib.changePage(one.id, { content: 'sensitive revision' })
    const three = lib.addPage({ title: 'Another', kind: 'csv-table', content: 'another secret' })
    expect(readFileSync(two.filePath, 'utf8')).not.toContain('sensitive')
    const original = readFileSync(one.filePath)
    writeFileSync(one.filePath, readFileSync(three.filePath))
    expect(() => lib.undoPage(one.id)).toThrow(/authenticate/)
    writeFileSync(one.filePath, readFileSync(two.filePath))
    expect(() => lib.undoPage(one.id)).toThrow(/authenticate/)
    expect(lib.readPage(two)).toBe('sensitive revision')
    writeFileSync(one.filePath, original)
    expect(lib.readPage(lib.undoPage(one.id))).toBe('sensitive draft')
    expect(existsSync(two.filePath)).toBe(false)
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
    expect(existsSync(join(home, 'artifacts', 'art_old.md'))).toBe(false)
    expect(readFileSync(join(home, 'artifacts', 'art_old.v1.sealed'), 'utf8')).not.toContain('From before')
  })
  it('freezes a delivered file even through a broken edit, restart and deletion of the working copy', async () => {
    await boot()
    const path = 'review.html'
    const original = '<h1>Revenue</h1><script>const ok=1</script>'
    writeFileSync(join(work,path), original)
    const first = await use('file_show',{path})
    expect(first.delivery).toMatch(/^[a-f0-9-]{36}$/)
    expect((await use('file_show',{path})).delivery).toEqual(first.delivery)
    const url = '/api/library/file?path='+path+'&delivery='+first.delivery
    const read = async () => fetch(os.http.baseUrl+url,{headers})
    writeFileSync(join(work,path),'<script>let = ;</script>')
    expect((await use('file_show',{path})).error).toContain('syntax')
    expect(await (await read()).text()).toBe(original)
    writeFileSync(join(work,path),'<h1>Revision</h1>')
    const second = await use('file_show',{path})
    expect(second.delivery).not.toEqual(first.delivery)
    await os.shutdown()
    await standin.close()
    await boot()
    expect((await get('/api/library')).deliveries).toHaveLength(2)
    expect(await (await read()).text()).toEqual(original)
    expect((await post('/api/library/remove-delivery',{id:first.delivery})).removed).toBe(true)
    expect((await read()).status).toEqual(404)
    expect(readFileSync(join(work,path),'utf8')).toEqual('<h1>Revision</h1>')
    rmSync(join(work,path))
    expect(await (await fetch(os.http.baseUrl+url.replace(first.delivery,second.delivery),{headers})).text()).toEqual('<h1>Revision</h1>')
  })

})

export const title = 'NEWLOOK'
export default async function ({ page, api, answer, wait }) {
  answer(/birthday/, { content: 'An orchid, clearly. Three ideas for **Lan**:\n\n1. A white moth orchid, easy to care for\n2. A visit to an orchid show together\n3. A book on growing them\n\n| Idea | Price |\n| --- | --- |\n| Orchid | about $35 |\n| Show | about $20 each |\n\nWant me to remind you a week before March 3?' })
  answer(/folder/, { toolCalls: [{ name: 'bash_exec', arguments: { command: 'mkdir -p holiday && ls' } }] }, { content: 'Done.' })
  answer(/tidy/, { toolCalls: [{ name: 'fs_list', arguments: { path: '.' } }] }, { toolCalls: [{ name: 'memory_recall', arguments: { query: 'notes' } }] }, { toolCalls: [{ name: 'fs_list', arguments: { path: 'pages' } }] }, { content: 'All tidy. Nothing had to move.' })
  answer(/headphones/, { content: 'The **Tern 2** is the best pick under $150. Three tests agree on its noise canceling.' })
  for (const c of ['My mother Lan loves orchids. Her birthday is March 3.', 'Prefers short answers', 'Runs three times a week']) await api('/api/memories/save', { content: c, category: 'preference' })
  const only = process.env.LOOK ?? ''
  const shots = async (list) => { for (const [path, name, extra] of list) { if (only && !name.match(only)) continue; await page.open(path); await wait(300); await extra?.(); await long(name) } }
  const long = async (name) => {
    const s = page.sizeName; const [w, base] = s === 'phone' ? [390, 844] : [1360, 850]
    const height = await page.run(`Math.max(${base}, Math.min(3200, Math.max(...[...document.querySelectorAll("#screen .scroll")].map(e => e.scrollHeight), 0)))`)
    if (height > base) await page.send('Emulation.setDeviceMetricsOverride', { width: w, height, deviceScaleFactor: 1, mobile: s === 'phone' })
    await page.shot(name).catch(e => console.log('LOOK ' + String(e).slice(0, 700)))
    if (height > base) await page.size(s)
  }
  await page.size('phone')
  await page.run("localStorage.setItem('nyx.theme','dark');localStorage.setItem('nyx.lang','en')")
  if (!only) await shots([['/', 'a0-home-empty'], ['/helpers', 'a1-helpers-empty'], ['/?new=1', 'a2-chat-new'], ['/library', 'a3-library-empty'], ['/activity', 'a4-activity-empty']])
  await api('/api/crew/helper', { name: 'Scout', job: 'You find things out for the owner. Search several sources and compare them.', reach: 'web', budget: 1 })
  await api('/api/crew/helper', { name: 'Coach', job: 'Habits, training and goals', reach: 'files', budget: 1 })
  await page.open('/?new=1'); await page.write('What could I get my mother for her birthday?'); await page.sees('Want me to remind you')
  const scout = (await api('/api/crew')).helpers.find(x => x.name === 'Scout').id
  await page.open(`/?chat=app-with-${scout}--abc123`); await page.write('Which headphones under $150?'); await page.sees('Tern 2')
  await page.open('/?new=1'); await page.write('Please tidy my notes'); await page.sees('All tidy')
  await page.open('/?new=1'); await page.write('Please make a folder for our holiday'); await page.sees('She waits until')
  await long('c3-question')
  await api('/api/plans/save', { title: 'Morning brief', prompt: 'Write my morning brief.', when: { kind: 'days', time: '07:30', days: [0,1,2,3,4,5,6] }, timeZone: 'America/Chicago' })
  await api('/api/library/tracker', { title: 'Workouts', columns: [{ name: 'Day', type: 'date' }, { name: 'What', type: 'text' }, { name: 'Minutes', type: 'number', unit: 'min', total: 'sum' }] })
  const { chats } = await api('/api/home')
  const at = w => '/?chat=' + encodeURIComponent(chats.find(c => c.title.includes(w))?.id)
  const all = [
    ['/', 'b0-home'], ['/', 'b1-menu', async () => { if (page.sizeName === 'phone') { await page.press('Menu'); await wait(300) } }], [at('birthday'), 'c0-chat'], [at('tidy'), 'c1-steps'], [`/?chat=app-with-${scout}--new1`, 'c2-helper-new'],
    ['/activity', 'd0-activity'], ['/plans', 'd1-plans'], ['/memory', 'd2-memory'], ['/playbooks', 'd3-playbooks'], ['/library', 'd4-library'], ['/helpers', 'e0-helpers'], ['/helpers?new=1', 'e1-create'], ['/helpers?id=' + scout, 'e2-helper'],
    ['/connections', 'f0-connections'], ['/settings', 'g0-settings'], ...['her', 'look', 'model', 'permissions', 'voice', 'quiet', 'browser', 'devices', 'sign-in', 'backups', 'address'].map((p, i) => [`/settings?page=${p}`, `g${String.fromCharCode(97 + i)}-${p}`]),
    ['/', 'h0-dialog', async () => { await page.press(page.sizeName === 'phone' ? 'New' : 'New'); await wait(300) }],
  ]
  await shots(all)
  await page.run("localStorage.setItem('nyx.theme','light');localStorage.setItem('nyx.lang','zh')")
  await shots(all.slice(0, 15).map(([p, n, x]) => [p, 'zh-' + n, n.includes('menu') ? async () => { await page.press('菜单') ; await wait(300) } : undefined]))
  await page.size('desktop')
  await shots(all.slice(0, 15).map(([p, n]) => [p, 'zl-' + n]))
  await page.run("localStorage.setItem('nyx.theme','dark');localStorage.setItem('nyx.lang','en')")
  await shots(all.slice(0, 18).concat(all.slice(-1)))
}

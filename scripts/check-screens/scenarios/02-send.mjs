export const title = 'NEWLOOK'
export default async function ({ page, api, answer, wait }) {
  answer(/birthday/, { content: 'An orchid, clearly. Three ideas for **Lan**:\n\n1. A white moth orchid, easy to care for\n2. A visit to an orchid show together\n3. A book on growing them\n\n| Idea | Price |\n| --- | --- |\n| Orchid | about $35 |\n| Show | about $20 each |\n\nWant me to remind you a week before March 3?' })
  answer(/folder/, { toolCalls: [{ name: 'bash_exec', arguments: { command: 'mkdir -p holiday && ls' } }] }, { content: 'Done.' })
  answer(/tidy/, { toolCalls: [{ name: 'fs_list', arguments: { path: '.' } }] }, { toolCalls: [{ name: 'memory_recall', arguments: { query: 'notes' } }] }, { toolCalls: [{ name: 'fs_list', arguments: { path: 'pages' } }] }, { content: 'All tidy. Nothing had to move.' })
  answer(/headphones/, { content: 'The **Tern 2** is the best pick under $150. Three tests agree on its noise canceling.' })
  for (const c of ['My mother Lan loves orchids. Her birthday is March 3.', 'Prefers short answers', 'Runs three times a week']) await api('/api/memories/save', { content: c, category: 'preference' })

  await api('/api/crew/helper', { name: 'Scout', job: 'Looks things up and compares', reach: 'web', budget: 1, look: { shape: 'circle', color: 'arctic', expression: 'curious', accessory: 'none' } })
  await api('/api/crew/helper', { name: 'Coach', job: 'Habits, training and goals', reach: 'files', budget: 1, look: { shape: 'capsule', color: 'jade', expression: 'happy', accessory: 'none' } })
  answer(/skipped/, { content: 'One skipped run is no lost week. How about twenty easy minutes tomorrow before breakfast?' })
  const { helpers } = await api('/api/crew'); const id = n => helpers.find(x => x.name === n).id
  const two = (name) => page.send('Emulation.setDeviceMetricsOverride', name === 'phone' ? { width: 390, height: 844, deviceScaleFactor: 2, mobile: true } : { width: 1360, height: 850, deviceScaleFactor: 1.5, mobile: false })
  await page.size('phone'); await two('phone')
  await page.run("localStorage.setItem('nyx.theme','dark');localStorage.setItem('nyx.lang','en')")
  await page.open('/?new=1'); await page.write('Please tidy my notes'); await page.sees('All tidy')
  await page.open('/?new=1'); await page.write('What could I get my mother for her birthday?'); await page.sees('Want me to remind you')
  await page.open(`/?chat=app-with-${id('Scout')}--abc123`); await page.write('Which headphones under $150?'); await page.sees('Tern 2')
  await page.open(`/?chat=app-with-${id('Coach')}--abc123`); await page.write('I skipped my run'); await page.sees('no lost week')
  await page.open('/?new=1'); await page.write('Please make a folder for our holiday'); await page.sees('She waits until'); await page.shot('p-question')
  const { chats } = await api('/api/home')
  const at = w => '/?chat=' + encodeURIComponent(chats.find(c => c.title.includes(w))?.id)
  const go = async (path, name, act) => { await page.open(path); await wait(300); await act?.(); await page.shot(name) }
  for (const size of ['phone', 'desktop']) for (const theme of ['dark', 'light']) {
    page.sizeName = size; await two(size)
    await page.run(`localStorage.setItem('nyx.theme','${theme}')`)
    const n = x => `p-${theme}-${x}`
    await go('/', n('home')); await go(at('birthday'), n('chat')); await go('/settings', n('settings')); await go('/activity', n('activity')); await go('/helpers?new=1', n('create'))
    if (size === 'phone') await go('/', n('menu'), async () => { await page.press('Menu'); await wait(300) })
  }
}

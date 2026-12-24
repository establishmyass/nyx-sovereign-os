export const title = 'Every screen as it is today'
export default async function ({ page, api, answer, wait }) {
  answer(/birthday/, { content: 'An orchid, clearly. Three ideas for **Lan**:\n\n1. A white moth orchid, easy to care for\n2. A visit to an orchid show together\n3. A book on growing them\n\n| Idea | Price |\n| --- | --- |\n| Orchid | about $35 |\n| Show | about $20 each |\n\nWant me to remind you a week before March 3?' })
  answer(/folder/, { toolCalls: [{ name: 'bash_exec', arguments: { command: 'mkdir -p holiday && ls' } }] }, { content: 'Done.' })
  for (const c of ['My mother Lan loves orchids. Her birthday is March 3.', 'Prefers short answers', 'Runs three times a week']) await api('/api/memories/save', { content: c, category: 'preference' })
  await api('/api/crew/helper', { name: 'Scout', job: 'You find things out for the owner.', reach: 'web', budget: 1 })
  await api('/api/crew/helper', { name: 'Coach', job: 'Habits, training and goals', reach: 'files', budget: 1 })
  await page.size('phone')
  await page.open('/?new=1'); await page.write('What could I get my mother for her birthday?'); await page.sees('Want me to remind you')
  await page.open('/?new=1'); await page.write('Please make a folder for our holiday'); await page.sees('She waits until')
  const long = async (name) => {
    const s = page.sizeName; const w = s === 'phone' ? 390 : 1360
    const height = await page.run('Math.min(6000, Math.max(...[...document.querySelectorAll(".scroll, main, body")].map(e => e.scrollHeight)) + 70)')
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height, deviceScaleFactor: 1, mobile: s === 'phone' })
    await page.shot(name).catch(e => console.log(String(e)))
    await page.size(s)
  }
  for (const size of ['phone', 'desktop']) for (const [theme, lang] of [['dark', 'en'], ['light', 'zh']]) {
    await page.size(size)
    await page.run(`localStorage.setItem('nyx.theme','${theme}');localStorage.setItem('nyx.lang','${lang}')`)
    for (const [path, name] of [['/', 'chat'], ['/activity', 'activity'], ['/library', 'library'], ['/nyx', 'nyx'], ['/devices', 'devices'], ['/cockpit?lang=' + lang, 'cockpit']]) {
      await page.open(path); await wait(500)
      await (['nyx', 'devices', 'activity'].includes(name) ? long : n => page.shot(n).catch(e => console.log(String(e))))(`old-${name}-${theme}`)
    }
  }
  await page.size('phone'); await page.run("localStorage.setItem('nyx.lang','en')")
  await page.open('/'); await page.press('Your chats'); await page.shot('old-drawer')
}

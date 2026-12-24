export const title = 'REST'
export default async function ({ page, api, answer, wait }) {
  const go = async (path, name, act) => { await page.open(path); await wait(400); await act?.(); await page.shot(name).catch(e => console.log('LOOK ' + String(e).slice(0, 500))) }
  answer(/long/, { toolCalls: [{ name: 'fs_list', arguments: { path: '.' } }] }, { content: 'Here is code:\n\n```python\nprint("a very long line of code that does not fit on a phone because it goes on and on")\n```\n\n> A quote\n\n- one\n- two\n\nhttps://example.com/averyveryveryveryveryverylongaddresswithoutanybreak/anotherverylongpart' })
  for (const size of ['phone', 'desktop']) for (const theme of ['dark', 'light']) {
    await page.size(size)
    await page.run(`localStorage.setItem('nyx.theme','${theme}');document.cookie='nyx_lang=en; Path=/'`)
    for (const tab of ['', '#models', '#marketplace', '#sentinel', '#soul', '#studio']) if (theme === 'dark' || tab === '') await go('/cockpit?lang=en' + tab, `r-${theme}-cockpit${tab.replace('#', '-')}`, async () => { if (tab) await page.run(`document.querySelector('[data-tab=${tab.slice(1)}]').click()`); await wait(300) })
  }
  await page.size('phone')
  await page.run("localStorage.setItem('nyx.theme','dark');localStorage.setItem('nyx.lang','en')")
  await api('/api/crew/helper', { name: 'Someone with an extremely long name here', job: 'A job\nwith two lines', reach: 'web', budget: 1 })
  await page.open('/?new=1'); await page.write('Averyveryverylongwordthatgoesonandonwithoutanyspaceatall-andmore-andmore long'); await page.sees('A quote'); await page.shot('r-long-chat')
  await go('/', 'r-long-home'); await go('/', 'r-long-menu', async () => { await page.press('Menu'); await wait(300) })
  const id = (await api('/api/crew')).helpers[0].id
  await go('/helpers?id=' + id, 'r-long-helper')
  await go('/settings?page=model', 'r-key', () => page.press('Add a key'))
  await go('/connections', 'r-telegram', () => page.press('Telegram'))
  await go('/memory', 'r-import', async () => { await page.press('New memory'); await page.press('Bring memories along') })
  await go('/plans', 'r-plan', async () => { await page.press('New plan'); await page.press('Morning brief') })
  await page.run("localStorage.setItem('nyx.size','huge')")
  for (const p of ['/', '/settings', '/activity', '/helpers?new=1', '/connections']) await go(p, 'r-huge' + p.replace(/\W+/g, '-'))
  await page.run("localStorage.removeItem('nyx.size')")
  const small = h => page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: h, deviceScaleFactor: 2, mobile: true })
  await small(470)
  await go('/?new=1', 'r-keys-chat', () => page.run("document.querySelector('textarea').focus()")); await go('/helpers?new=1', 'r-keys-create'); await go('/', 'r-keys-search', () => page.run("document.querySelector('input[type=search], .search input')?.focus()"))
  await page.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 2, mobile: true })
  await go('/', 'r-tiny-home'); await go('/settings', 'r-tiny-settings'); await go('/helpers?new=1', 'r-tiny-create'); await go('/memory', 'r-tiny-memory')
  await small(844)
  await page.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 1100, deviceScaleFactor: 1, mobile: true })
  await go('/', 'r-tablet-home'); await go('/connections', 'r-tablet-connections')
  await small(844)
  await page.open('/settings'); await page.open('/'); await wait(800)
  await page.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 })
  await wait(1500); await page.shot('r-off-home').catch(() => {})
  for (const [q, n] of [['a.chat', 'chat'], ['a[href="/plans"]', 'plans'], ['a[href="/settings"]', 'settings']]) { await page.run(`document.querySelector('${q}')?.click()`).catch(() => {}); await wait(900); await page.shot('r-off-' + n).catch(() => {}) }
  await page.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }); await wait(1000)
  // The sign-in as a stranger sees it.
  const { cookies } = await page.send('Network.getCookies').catch(() => ({ cookies: [] }))
  await page.send('Network.clearBrowserCookies')
  for (const [l, th] of [['en', 'dark'], ['zh', 'light']]) { await page.run(`localStorage.setItem('nyx.lang','${l}');localStorage.setItem('nyx.theme','${th}')`); await go('/sign-in', 'r-sign-in-' + l); await go('/setup', 'r-setup-' + l) }
  for (const c of cookies) await page.send('Network.setCookie', c)
}

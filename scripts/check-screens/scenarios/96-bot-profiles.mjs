import { deepStrictEqual, doesNotMatch, notStrictEqual, strictEqual } from 'node:assert/strict'

export const title = 'Website sign-ins and browser proxy settings stay with the selected Bot'

// Only the router is a fixture. The browser UI, owner session, Bot, vault and login API are real.
function routerFixture(id, name) {
  const real = window.fetch
  const changes = []
  window.profileChanges = changes
  const state = {
    ok: true, state: 'on', ready: true, rules: [], last: [],
    proxies: ['home', 'studio'].map(name => ({ name, kind: 'http', host: name + '.example', port: 3128 })),
    targets: [
      { door: 'browser', id: '', name: 'Nyx', via: 'home' },
      { door: 'workspace', id, name: 'Editor', via: 'stop' },
      { door: 'browser', id, name, via: '' },
    ],
  }
  window.fetch = async (url, options) => {
    const path = new URL(url, location.href).pathname
    if (!path.startsWith('/api/way-out')) return real(url, options)
    if (path === '/api/way-out' && (options?.method ?? 'GET') === 'GET') return Response.json(state)
    if (path === '/api/way-out/binding' && options?.method === 'POST') {
      const request = JSON.parse(options.body)
      changes.push(request)
      const target = state.targets.find(item => item.id === request.id && item.door === request.door)
      if (target) { target.via = request.via; return Response.json(state) }
    }
    throw new Error('Unexpected network settings request.')
  }
}

export default async function ({ page, api, until }) {
  const name = 'Meridian'
  const { id } = await api('/api/crew/helper', { name, job: 'Organize travel notes.', reach: 'web' })
  const budget = async () => (await api('/api/crew')).helpers.find(bot => bot.id === id).budget
  const profile = `/bots?id=${encodeURIComponent(id)}`
  const route = (key, bot) => `/settings?page=${key}&bot=${encodeURIComponent(bot)}`
  const at = path => until(`Opening ${path}`, async () => await page.run('location.pathname + location.search') === path)
  const site = 'profiles.example'
  const mainUser = 'main@profiles.example'
  const botUser = 'meridian@profiles.example'
  const selected = () => page.run(`document.querySelector('main select[aria-label="Assign a proxy"]')?.value`)
  let identifier
  try {
    await api('/api/logins/save', { site, user: mainUser, password: 'fixture-main-password' })
    await page.size('desktop')
    await page.open(profile)
    strictEqual(await budget(), 0)
    const color = async () => (await api('/api/crew')).helpers.find(bot => bot.id === id).look.color
    const oldColor = await color()
    await page.press('Change its look')
    await until('Choose a new color', () => page.run(`(() => {
      const other = document.querySelector('dialog[open] .moons button[aria-checked=false]')
      if (!other) return false
      other.click()
      return true
    })()`))
    await page.press('Save')
    await until('Bot color persisted', async () => await color() !== oldColor)
    await page.open(profile)
    for (const amount of [1.25, 0]) {
      await page.press('Daily spending limit', 'main')
      await page.fill('Daily limit in USD', String(amount))
      await page.press('Save')
      await until('Saving the optional daily limit', async () => await budget() === amount)
      await page.sees(amount ? '$1.25' : 'Off')
    }
    await page.press('Website sign-ins', 'main')
    await at(route('logins', id))
    await page.sees('None yet.')
    strictEqual((await page.text()).includes(mainUser), false)
    await page.press('Add a sign-in', 'main')
    await page.fill('Website', site)
    await page.fill('User name or mail address', botUser)
    await page.fill('Password', 'fixture-bot-password')
    await page.press('Save')
    await page.sees(botUser)
    strictEqual((await page.text()).includes(mainUser), false)
    await page.shot('96-bot-sign-ins')

    const main = (await api('/api/logins')).logins.filter(login => login.site === site)
    const bot = (await api(`/api/logins?bot=${encodeURIComponent(id)}`)).logins
    deepStrictEqual(main.map(login => login.user), [mainUser])
    deepStrictEqual(bot.map(login => login.user), [botUser])
    notStrictEqual(bot[0].id, main[0].id)
    doesNotMatch(JSON.stringify([main, bot]), /fixture-(main|bot)-password/)
    await page.open('/settings?page=logins')
    await page.sees(mainUser)
    strictEqual((await page.text()).includes(botUser), false)

    ;({ identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(${String(routerFixture)})(${JSON.stringify(id)}, ${JSON.stringify(name)})`,
    }))
    await page.open(profile)
    await page.press('Browser proxy', 'main')
    await at(route('way-out', id))
    await page.sees('Add a proxy and use it here')
    await page.sees(name)
    strictEqual(await selected(), '')
    await page.fill('Assign a proxy', 'studio')
    await page.sees('Test proxy')
    deepStrictEqual(await page.run('window.profileChanges'), [{ door: 'browser', id, via: 'studio' }])
    strictEqual(await selected(), 'studio')
    await page.shot('96-bot-proxy')
    await page.press('Network and proxies', 'main .stack')
    await page.sees('Bot browsers')
    await page.press('Nyx', 'main .stack')
    await at(route('way-out', ''))
    await page.sees('Test proxy')
    strictEqual(await selected(), 'home')

    await page.size('phone')
    await page.open(profile)
    await page.press('Open browser', 'main')
    await at(route('browser', id))
    await page.press('Browser settings')
    await page.press('Browser proxy')
    await at(route('way-out', id))
    await page.sees('Add a proxy and use it here')
    await page.sees(name)
    await page.shot('96-bot-proxy')
    await page.open(route('browser', id))
    await page.press('Browser settings')
    await page.press('Website sign-ins')
    await at(route('logins', id))
    await page.sees(botUser)
    strictEqual((await page.text()).includes(mainUser), false)
    await page.shot('96-bot-sign-ins')
  } finally {
    if (identifier) await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    for (const bot of [id, '']) {
      const { logins } = await api(`/api/logins?bot=${encodeURIComponent(bot)}`)
      for (const login of logins) if (login.site === site && [mainUser, botUser].includes(login.user)) await api('/api/logins/remove', { bot, id: login.id })
    }
    await api('/api/crew/helper/forget', { id })
  }
}

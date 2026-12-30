import { createServer } from 'node:http'
import { STANDIN_TOKEN } from '../../../packages/channels/tests/support/telegram-standin.ts'

export const title = 'One explicit model probe opens chat. Optional services can wait.'

const READY = /friendly sentence that you are ready/

export default async function ({ page, api, answer, until, telegram, model }) {
  const search = createServer((_request, response) => { response.end(JSON.stringify({ results: [{ title: 'The weather for tomorrow', url: 'https://example.com/' }] })) })
  await new Promise(resolve => search.listen(0, '127.0.0.1', resolve))
  const before = (await api('/api/nyx')).persona
  const lost = words => until(`"${words}" gone`, async () => !(await page.text()).includes(words))
  try {
    answer(READY, { content: 'Hi! I am here and ready when you are.' })
    await page.size('phone')
    await page.open('/')
    await page.sees('Finish setup')
    await page.shot('03-home')
    await page.press('Finish setup')
    await page.sees('Everything else here is optional.')
    await page.shot('03-overview')

    const probes = model.requests.length
    await page.press('AI model', 'main')
    await page.sees('Verify and start')
    if (model.requests.length !== probes) throw new Error('Opening the screen should never charge for a probe.')
    await page.fill('Provider', 'deepseek')
    await page.shot('03-model')
    await page.fill('API key', 'a-key-from-last-year')
    await page.press('Verify and start')
    await page.sees('DeepSeek refused the key')
    await page.shot('03-model-refused')
    await page.fill('API key', 'standin-key')
    await page.press('Verify and start')
    await until('The empty chat is ready', () => page.run('!!document.querySelector(".talk textarea:not(:disabled)")'))
    if (model.requests.length !== probes + 1) throw new Error('Expected a single accepted model probe.')
    await page.shot('03-ready')
    await page.open('/what-works?step=you')
    await page.sees('First, about you')
    await page.fill('Your name', 'Sam')
    await page.shot('03-you')
    await page.press('Continue')

    await page.sees('Set up web search')
    await lost('Trying it…')
    await page.press('Your own SearXNG server', '[role=radiogroup]')
    await page.fill('Address', `http://127.0.0.1:${search.address().port}`)
    await page.press('Try it')
    await page.sees('It works, with your own search server')
    await page.shot('03-search')
    await page.press('Continue')

    await page.sees('Connect your mail and calendar')
    await page.shot('03-accounts')
    await page.press('Go on without it')

    await page.sees('Start a task')
    await page.sees('A brief every morning at 7:30')
    await page.run('document.querySelector(".setup .switch input").click()')
    await page.sees('A scheduled task is active')
    await page.shot('03-first')
    await page.press('Finish')
    await until('The main conversation', () => page.run('location.pathname + location.search === "/" && !!document.querySelector(".talk .composer textarea:not(:disabled)")'))
    await lost('Finish setup')

    // Telegram has its page under Connections, and her address one in the settings.
    await page.open('/connections')
    await page.press('Telegram', 'main')
    await page.fill('Token', '123456:AAE-a-token-of-somebody-else')
    await page.press('Go on')
    await page.sees('Telegram doesn\'t know this token')
    await page.fill('Token', STANDIN_TOKEN)
    await page.press('Go on')
    await page.sees('Waiting for you to press Start')
    await page.shot('03-telegram')
    telegram.write(4242, `/start ${new URL(await page.run('document.querySelector(".setup .scan a").href')).searchParams.get('start')}`)
    await page.sees('Check the Telegram account')
    await page.sees('4242')
    await page.press('Allow and send greeting')
    await page.sees('1 account')
    if (telegram.sent.at(-1)?.chatId !== '4242') throw new Error('She said nothing in Telegram.')
    await api('/api/address', { domain: 'nyx.localhost' })
    await page.open('/settings?page=address')
    await page.sees('Scan this with the camera of your phone')
    await page.shot('03-address')
    await api('/api/address', { domain: '' })

    const { persona } = await api('/api/nyx')
    // The browser notes each key and token that was refused on purpose.
    if (page.problems.every(problem => /\(Bad Request\) .*\/api\/setup\/(?:connect|key|telegram)$/.test(problem))) page.problems.length = 0
    if (persona.ownerTitle !== 'Sam') throw new Error(`She didn't take the answers: ${JSON.stringify(persona)}`)

    for (const size of ['phone', 'desktop']) {
      await page.size(size)
      await page.open('/what-works')
      await page.sees('What works')
      await page.press('Try everything now')
      await page.sees('Tried ')
      await page.shot('04-what-works')
    }
    for (const step of ['you', 'model', 'search', 'accounts', 'first']) {
      await page.open(`/what-works?step=${step}`)
      await page.sees(step === 'model' ? 'Verify and start' : step === 'first' ? 'Finish' : /Continue|Go on without it/)
      await page.shot(`04-${step}`)
    }

    // The money on the account runs out.
    answer(READY, { status: 402, errorMessage: 'Insufficient Balance' })
    await api('/api/setup/check', { id: 'model' })
    await page.size('phone')
    await page.open('/')
    await page.sees('Model unavailable')
    await page.sees('no money left')
    await page.shot('04-home-broken')
  } finally {
    search.close()
    // The refused key and the empty account were a part of this.
    model.refusals.length = 0
    answer(READY, { content: 'Hi! I am here and ready when you are.' })
    await api('/api/setup/check', { id: 'model' })
    await api('/api/nyx/key', { name: 'SEARXNG_URL', value: '' })
    await api('/api/nyx/her', { ownerTitle: before.ownerTitle })
    await api('/api/nyx/chat-app', { channel: 'telegram', remove: true })
    for (const plan of (await api('/api/plans')).plans) await api('/api/plans/delete', { id: plan.id })
  }
}

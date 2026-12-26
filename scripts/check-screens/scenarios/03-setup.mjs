import { createServer } from 'node:http'
import { STANDIN_TOKEN } from '../../../packages/channels/tests/support/telegram-standin.ts'

export const title = 'She is set up one step at a time, each step is tried for real, and the first screen says when something stops working'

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
    await page.sees('Finish setting her up')
    await page.shot('03-home')
    await page.press('Finish setting her up')
    await page.sees('Nine short steps')
    await page.shot('03-overview')

    await page.press('Start')
    await page.sees('First, about you')
    await page.fill('What she calls you', 'Sam')
    await page.shot('03-you')
    await page.press('Continue')

    // The key from the server's own settings is tried at once.
    await page.sees('DeepSeek answers, and your key works')
    await page.shot('03-model-works')
    await page.press('DeepSeek', '.setup .stack')
    await page.press('DeepSeek', '[role=radiogroup]')
    await page.fill('DeepSeek key', 'a-key-from-last-year')
    await page.press('Try it')
    await page.sees('DeepSeek refused the key')
    await page.shot('03-model-refused')
    await page.fill('DeepSeek key', 'standin-key')
    await page.press('Try it')
    await lost('DeepSeek refused the key')
    await page.sees('I am here and ready when you are')
    await page.press('Continue')

    await page.sees('Let her search the web')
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

    await page.sees('Write to her on Telegram')
    await page.fill('Token', '123456:AAE-a-token-of-somebody-else')
    await page.press('Go on')
    await page.sees('Telegram doesn\'t know this token')
    await page.fill('Token', STANDIN_TOKEN)
    await page.press('Go on')
    await page.sees('Waiting for you to press Start')
    await page.shot('03-telegram')
    telegram.write(4242, `/start ${new URL(await page.run('document.querySelector(".setup .scan a").href')).searchParams.get('start')}`)
    await page.sees('Write to her at @luna_test_bot')
    if (telegram.sent.at(-1)?.chatId !== '4242') throw new Error('She said nothing in Telegram.')
    await page.press('Continue')

    await page.sees('Give her more to work with')
    await page.press('Compare before I buy', 'main')
    await until('The skill is hers', async () => (await api('/api/crew')).playbooks.length > 0)
    await page.shot('03-more')
    await page.press('Continue')

    await page.sees('What she does by herself')
    await page.shot('03-asks')
    await page.press('Turbo', '[role=radiogroup]')
    await page.press('Continue')
    await until('The choice is saved', async () => (await api('/api/autonomy/presets')).active === 'turbo')
    await api('/api/autonomy/preset', { id: 'ask-first' })

    await page.sees('She needs an address of her own')
    await page.sees('203.0.113.7')
    await page.shot('03-phone')
    await page.press('Go on without it')

    await page.sees('Give her something to do')
    await page.sees('A brief every morning at 7:30')
    await page.run('document.querySelector(".setup .switch input").click()')
    await page.sees('She does something by herself already')
    await page.shot('03-first')
    await page.press('Finish')
    await until('The first screen', () => page.run('document.querySelector(".home .hero .face") !== null'))
    await lost('Finish setting her up')
    const { persona } = await api('/api/nyx')
    // The browser notes each key and token that was refused on purpose.
    if (page.problems.every(problem => /\(Bad Request\) .*\/api\/setup\/(?:key|telegram)$/.test(problem))) page.problems.length = 0
    if (persona.ownerTitle !== 'Sam') throw new Error(`She didn't take the answers: ${JSON.stringify(persona)}`)

    for (const size of ['phone', 'desktop']) {
      await page.size(size)
      await page.open('/what-works')
      await page.sees('What works')
      await page.press('Try everything now')
      await page.sees('Tried ')
      await page.shot('04-what-works')
    }
    for (const step of ['you', 'model', 'search', 'accounts', 'telegram', 'phone', 'first']) {
      await page.open(`/what-works?step=${step}`)
      await page.sees(step === 'first' ? 'Finish' : /Continue|Go on without it/)
      await page.shot(`04-${step}`)
    }

    // The money on the account runs out.
    answer(READY, { status: 402, errorMessage: 'Insufficient Balance' })
    await api('/api/setup/check', { id: 'model' })
    await page.size('phone')
    await page.open('/')
    await page.sees('Her AI model doesn\'t work')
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

export const title = 'She keeps a correction with the owner\'s words, and lets it go when they take it back'

export default async function ({ page, answer, api, wait }) {
  answer(/sum up the bill/, { content: 'Power, water and the internet connection are on it, and in the end it comes to **84 dollars**.' })
  answer(/total first/, { toolCalls: [{ name: 'memory_learn', arguments: { rule: 'Put the total first when you sum up a bill.', from: 'corrected', quote: 'put the total first', fits: 'bills, invoices' } }] }, { content: 'The total first from now on.' })
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.open('/?new=1')
    await page.write('Please sum up the bill')
    await page.sees('84 dollars')
    await page.write('For bills, put the total first')
    await page.sees('From now on Put the total first when you sum up a bill.')
    await page.shot('35-learned-in-chat')

    await page.press('Do this differently next time')
    await page.fill('What she should do differently', 'Name the due date too.')
    await page.shot('36-correct')
    await page.press('Save')
    await page.sees('Name the due date too.')

    await page.open('/memory')
    await page.sees('You corrected her: “put the total first”')
    await page.shot('37-what-she-learned')
    await page.press('Put the total first when you sum up a bill.')
    await page.shot('38-change-rule')
    await page.press('Take it back')
    await page.sees('What you took back')
    await wait(300)
    if ((await api('/api/learned')).rules.some(item => item.rule.startsWith('Put the total first'))) throw new Error('The rule still counts.')
    for (const item of (await api('/api/learned')).rules) await api('/api/learned/switch', { id: item.id, on: false })
  }
  await page.size('phone')
  await page.open('/settings?page=her')
  await page.sees('How she should be')
  await page.press('Tell me when I\'m wrong.')
  await page.sees('Saved')
  await page.shot('39-who-she-is')
  await api('/api/nyx/her', { customCharter: '' })
}

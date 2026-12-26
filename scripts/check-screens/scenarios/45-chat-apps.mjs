import { ONEBOT_TOKEN, startOneBotStandin } from '../../../packages/channels/tests/support/onebot-standin.ts'

export const title = 'A chat app is connected from its form after a real try, and only the accounts that the owner allows get an answer'

export default async function ({ page, api, answer, until }) {
  const qq = await startOneBotStandin()
  const stateOf = async () => (await api('/api/nyx')).connections.find(app => app.channel === 'qq')
  try {
    answer(/Are you there on QQ/, { content: 'Yes, here too.' })
    await page.size('phone')
    await page.open('/connections')
    await page.sees('Your account at X')
    // Each form fits on the phone, also the longest ones.
    for (const name of ['Discord', 'Slack', 'WhatsApp', 'Feishu', 'SMS', 'X']) {
      await page.press(name, '.stack')
      await page.sees(name === 'X' ? 'Paste this address as the callback address.' : 'Connect')
      await page.shot(`45-${name.toLowerCase()}`)
      await page.press('Cancel')
    }
    await page.press('QQ', '.stack')
    await page.fill('Address of the OneBot server', qq.url)
    await page.fill('Access token', 'a token from last year')
    await page.fill('Your QQ number. More than one with commas between them.', '10001')
    await page.press('Connect')
    await page.sees('A token has no spaces in it')
    await page.fill('Access token', 'last-years-token')
    await page.press('Connect')
    await page.sees('The OneBot server didn\'t take this access token')
    await page.shot('45-refused')
    await page.fill('Access token', ONEBOT_TOKEN)
    await page.press('Connect')
    await until('QQ is connected', async () => (await stateOf()).connected)
    await page.sees('1 account')

    qq.write(20002, [{ type: 'text', data: { text: 'Are you there on QQ?' } }])
    await until('The stranger is noted', async () => (await api('/api/nyx')).turnedAway.length > 0)
    await page.open('/connections')
    await page.sees('Got no answer')
    await page.press('n20002')
    await page.sees('Allow n20002?')
    await page.shot('45-allow')
    await page.press('Allow')
    await page.sees('2 accounts')
    qq.write(20002, [{ type: 'text', data: { text: 'Are you there on QQ?' } }])
    await until('Her answer on QQ', () => qq.calls.some(({ params }) => JSON.stringify(params).includes('Yes, here too.')), 20)
    await page.shot('45-connections')
    await page.press('QQ', '.stack')
    await page.press('Disconnect')
    await page.press('Disconnect')
    await until('QQ is gone', async () => !(await stateOf()).connected)
  } finally {
    // A refused form is an answer with an error, and the browser notes each of them.
    if (page.problems.every(problem => /\(Bad Request\) .*\/api\/nyx\/chat-app$/.test(problem))) page.problems.length = 0
    await qq.close()
  }
}

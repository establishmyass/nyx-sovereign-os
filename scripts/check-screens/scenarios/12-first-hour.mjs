export const title = 'A new owner understands what she asks, gets help when the key is wrong, and loses nothing when she is away'

const use = (name, args) => ({ toolCalls: [{ name, arguments: args }] })

export default async function ({ page, api, answer, model, until, restart }) {
  answer(/keep an eye on prices/, use('teammate_manage', { op: 'create', name: 'Penny', personaPrompt: 'You watch prices.', allowedTools: ['web_search', 'tracker_make'], dailyBudgetUsd: 1 }), { content: 'Then I do it myself.' })
  answer(/is the key right/, { status: 401, errorMessage: 'Authentication Fails' })
  answer(/while you were away/, { content: 'I am back, and I have it.' })
  await page.size('phone')

  // What a helper may use stands there in plain words, and not with the names of tools.
  await page.open('/?new=1')
  await page.write('Please keep an eye on prices')
  await page.sees('May use: Search the web, Start a tracker')
  await page.sees('Make a helper Penny')
  await page.shot('12-helper')

  // The question outlives a restart, and its step stands there once.
  await restart()
  await page.open(await page.run('location.pathname + location.search'))
  await page.sees('May use: Search the web, Start a tracker')
  await until('The step is there once', async () => (await page.text()).split('Make a helper').length === 2)
  // Whoever presses the button with the keyboard goes on in the field below.
  await page.run('[...document.querySelectorAll(".question button")].find(button => button.textContent === "Deny").focus({ focusVisible: true })')
  for (const type of ['rawKeyDown', 'char', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' })
  await page.sees('Then I do it myself.')
  if (!await page.run('document.activeElement.matches(".composer textarea")')) throw new Error('The keyboard lost its place after the answer.')

  // Its page says what it got.
  await page.open('/?new=1')
  await page.write('Please keep an eye on prices')
  await page.press('Approve')
  await until('The helper is there', async () => (await api('/api/crew')).helpers.some(helper => helper.id === 'penny'))
  await page.open('/helpers?id=penny')
  await page.sees('It may use now: Search the web, Start a tracker')
  await api('/api/crew/helper/forget', { id: 'penny' })

  // Before the owner takes a preset, the page for it says what counts. Here nothing keeps her programs apart, so that is
  // the same as the first preset, and the answer of a server with walls is put in its place.
  await page.run(`(() => { const real = window.fetch; window.fetch = async (path, options) => { const answer = await real(path, options); return path === '/api/autonomy/presets' ? new Response(JSON.stringify({ ...await answer.json(), active: '' })) : answer } })()`)
  await page.run('dispatchEvent(new CustomEvent("nyx:go", { detail: "/settings?page=permissions" }))')
  await page.sees('You chose none of these yet')
  await page.sees('As usual: Ask')

  // A list shows the words of an answer, without what only the chat can show.
  const line = await page.run('import("/app/js/chats.js").then(chats => chats.plain("Quiet [s1, s2], and near [s3](https://example.com/a).\\n\\n| Day | Open |\\n|---|:--|\\n| Friday | yes |"))')
  if (line !== 'Quiet, and near. Day Open Friday yes') throw new Error(`The line says: ${line}`)

  // A wrong key leads to the place for a new one.
  const refusals = model.refusals.length
  await page.open('/?new=1')
  await page.write('Tell me, is the key right?')
  await page.sees('refused the key')
  await page.shot('12-wrong-key')
  await page.press('AI model', '.problem')
  await page.sees('How she thinks')
  model.refusals.splice(refusals)
  await page.open('/what-works?step=model')
  await page.fill('Provider', 'openai')
  await page.fill('API key', 'placeholder')
  await until('The field for the key is in sight', () => page.run('(() => { const { top, bottom } = document.querySelector("#connect-key").getBoundingClientRect(); return top > 0 && bottom < innerHeight })()'))
  await page.shot('12-key')

  // What is written while she is away goes out when she is back, also when another screen is open by then.
  await page.open('/?new=1')
  const chat = await page.run('new URLSearchParams(location.search).get("chat")')
  await restart(async () => {
    await page.write('I wrote this while you were away')
    await page.sees('Will send when you\'re back online', 30)
    await page.press('Back')
    await page.sees('No connection')
  })
  await until('She has the message', async () => (await api(`/api/runs?sessionId=${chat}`)).runs.some(run => run.status === 'done'), 40)
  await page.sees('I am back, and I have it.')
  // The browser notes each try to reach her meanwhile.
  page.problems.length = 0
}

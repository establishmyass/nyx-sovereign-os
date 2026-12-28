export const title = 'She answers while a question waits, hears what is added in a call, and a helper answers in her chat'

const use = (name, args) => ({ toolCalls: [{ name, arguments: args }] })

export default async function ({ page, api, answer, until, wait }) {
  answer(/make a file for the trip/, use('bash_exec', { command: 'echo trip > trip.txt' }))
  answer(/how is the weather/, { content: 'Sunny, twenty degrees.' }, { content: 'And the file for the trip is there.' })
  answer(/find me a flight/, use('goal_start', { title: 'Flight to Lisbon', wish: 'Find a flight to Lisbon' }), { content: 'I look for one, and tell you here.' })
  answer(/\[Goal\] "Flight to Lisbon"/, use('goal_update', { state: 'done', text: 'The cheapest one costs 312 euros, on May 3.' }), { content: 'Found.' })
  // What she reads last then is the news, and after it the step is done.
  answer(/It leaves at ten/, { content: 'The list is made.' })
  answer(/\[Goal check\]/, { content: 'MET: the price stands there' })
  answer(/find a train and make a list/, use('goal_start', { title: 'Train to Porto', wish: 'Find a train to Porto' }), use('bash_exec', { command: 'echo list > list.txt' }), { content: 'The list is made.' })
  answer(/\[Goal\] "Train to Porto"/, use('goal_update', { state: 'done', text: 'It leaves at ten.' }), { content: 'Found.' })
  answer(/@Scout when does the museum open/, { content: 'At nine, and it is closed on Mondays.' })
  answer(/look into my files/, { ...use('fs_read', { list: true }), delayMs: 1500 }, { content: 'This is never said.' })
  answer(/and count them/, { content: 'I looked, and there are three of them.' })
  for (const { id } of (await api('/api/crew')).helpers) await api('/api/crew/helper/forget', { id })
  await api('/api/crew/helper', { name: 'Scout', job: 'You look things up.', reach: 'web', budget: 1 })
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.openArchive('beside')
    await page.write('Please make a file for the trip')
    await page.sees('Approval expires at')
    await page.write('By the way, how is the weather?')
    await page.sees('Sunny, twenty degrees.')
    await page.sees('Received')
    // The question is still there, and the step comes after the yes.
    await page.shot('36-beside')
    await page.press('Approve')
    await page.sees('the file for the trip is there')
    await until('the chat is free again', async () => !(await page.text()).includes('Working on it'))
    await page.shot('37-after-the-yes')

    await page.openArchive('flight')
    await page.write('Please find me a flight')
    await page.sees('tell you here')
    await page.sees('Done: Flight to Lisbon')
    await page.sees('312 euros')
    await page.shot('38-result')

    // News come below a question that still stands, and its step ends where it began.
    await page.openArchive('train')
    await page.write('Please find a train and make a list')
    await page.sees('Approval expires at')
    await page.sees('It leaves at ten.')
    await page.shot('38-news-below-a-question')
    await page.press('Approve')
    await page.sees('The list is made.')
    await until('no step is open', () => page.run('[...document.querySelectorAll(".hers details.step")].every(step => step.dataset.state !== undefined && step.dataset.state !== "running")'))

    await page.fill('Message Nyx', '@Sc')
    await page.press('Scout', '.composer .names')
    if (!await page.run('document.querySelector(".talk textarea").value === "@Scout "')) throw new Error('The name isn\'t in the field.')
    await page.write('@Scout when does the museum open?')
    await page.sees('closed on Mondays')
    await until('the answer has the helper\'s name', () => page.run('[...document.querySelectorAll(".hers > .by b")].some(name => name.textContent === "Scout")'))
    await page.shot('39-helper-answers')
    await wait(300)
  }

  // In a call, too: a new sentence is heard, and what she was doing goes on.
  await page.size('phone')
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() { window.heardBy = this }
      stop() {}
      abort() { window.heardBy = undefined }
    }` })
  const say = words => page.run(`window.heardBy.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: ${JSON.stringify(words)} }], { isFinal: true })] })`)
  const chat = await page.openArchive('voice_followup')
  await page.press('Voice call')
  await page.sees('Listening')
  await until('the microphone is open', () => page.run('window.heardBy !== undefined'))
  await say('look into my files')
  await page.sees('Thinking')
  await wait(500)
  await say('and count them')
  await page.sees('there are three of them')
  await page.press('Hang up')
  await page.sees('there are three of them')
  const { runs } = await api(`/api/runs?sessionId=${chat}`)
  if (runs.length !== 2 || runs.some(({ status }) => status !== 'done')) throw new Error(`The work ended: ${JSON.stringify(runs.map(({ title, status }) => [title, status]))}`)
  if ((await page.text()).includes('never said')) throw new Error('She answered without the second sentence.')
  await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
}

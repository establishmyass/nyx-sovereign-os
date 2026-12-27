export const title = '"Talk" on the phone\'s icon opens a new chat and calls her at once, one time'

export default async function ({ page, answer }) {
  answer(/what time is dinner/, { content: 'Dinner is at seven.' })
  // The browser of this check has no microphone. This one hears what the check says.
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() { window.heardBy = this }
      stop() {}
      abort() { window.heardBy = undefined }
    }` })
  const isCalling = () => page.run('document.querySelector("dialog.call[open]") !== null && window.heardBy !== undefined')
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.open('/?new=1&call=1')
    await page.sees('Hang up')
    await page.sees('Listening')
    // It is there for screen readers. Nobody sees a word that describes her.
    if (await page.run('document.querySelector(".call-status").getBoundingClientRect().width') > 1) throw new Error('A line says what she does.')
    if (!await isCalling()) throw new Error('She doesn\'t listen.')
    const address = await page.run('location.search')
    if (!/^\?chat=app-[\w-]+$/.test(address)) throw new Error(`The address is still ${address}`)
    await page.run('window.heardBy.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: "what time is dinner" }], { isFinal: true })] })')
    await page.sees('Dinner is at seven.')
    await page.shot('36-talk')
    await page.press('Hang up')
    if (await isCalling()) throw new Error('The call goes on.')
    await page.sees('Dinner is at seven.')
    // Loading the page again is no wish to talk.
    await page.open(`/${address}`)
    await page.sees('Dinner is at seven.')
    if (await isCalling()) throw new Error('She calls again by herself.')
  }
  await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
}

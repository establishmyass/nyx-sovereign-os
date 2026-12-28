export const title = 'Dictation focuses the approval card, including a partial transcript and a restored draft'

export default async function ({ page, answer, wait, until }) {
  answer(/make a folder for dictation/, { toolCalls: [{ name: 'bash_exec', arguments: { command: 'mkdir -p dictation' } }] }, { content: 'The dictation folder is ready.' })
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() { window.recorder = this }
      abort() { window.aborted = true }
    }
  ` })
  const check = async () => {
    await page.sees('Approval expires at')
    await wait(1600)
    await page.press('Send', '.composer')
    await page.sees('Review the pending request first.')
    if (!await page.run('document.activeElement.matches(".messages .question:not(.answered)")')) throw new Error('Focus did not move to the pending card.')
  }
  try {
    await page.size('desktop')
    await page.openArchive('dictation')
    await page.write('Please make a folder for dictation')
    await page.sees('Approval expires at')
    await page.press('Dictate', '.composer')
    await until('Starting dictation', () => page.run('!!window.recorder'))
    await page.run('recorder.onresult({resultIndex: 0, results: [[{transcript: "yes"}]]})')
    await check()
    await page.run('recorder.onresult({resultIndex: 0, results: [[{transcript: "late"}]]})')
    if (!await page.run('window.aborted && document.querySelector(".composer textarea").value === "yes"')) throw new Error('Recognition continued after review.')
    await page.openArchive('dictation')
    await check()
    await page.press('Approve', '.question:not(.answered)')
    await page.sees('The dictation folder is ready.')
  } finally {
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }
}

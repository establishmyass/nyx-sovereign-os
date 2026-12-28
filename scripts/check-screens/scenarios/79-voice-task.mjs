import { connectComputer, pair } from '../../../apps/desktop/src/computer/computer.js'
import { StandinDriver } from '../../../apps/desktop/tests/support/standin-driver.js'

export const title = 'Start a voice task from a paired computer, approve in the call, take over and stop'

export default async function ({ page, api, answer, until, home }) {
  const id = 'computer-voice'
  const { code } = await api('/api/computers/pair', {})
  const driver = new StandinDriver()
  const computer = connectComputer({ driver, server: home, platform: 'linux', ...await pair(home, code, id) })
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() { window.heardBy = this }
      abort() { window.heardBy = undefined }
    }` })
  answer(/open the notebook by voice/,
    { toolCalls: [{ name: 'computer', arguments: { op: 'open', computer: 'other', apps: ['Notes'], reason: 'Wrong device' } }] },
    { toolCalls: [{ name: 'computer', arguments: { op: 'open', computer: id, apps: ['Notes'], reason: 'Open the notebook by voice' } }] },
    { content: 'Your notebook is ready.' })
  const dialog = 'dialog.call[open]'
  const visible = text => until(text, () => page.run(`document.querySelector('${dialog}')?.innerText.includes(${JSON.stringify(text)})`))
  try {
    const { voice } = await api('/api/voice/access', { start: true })
    const rejected = await api('/api/messages', { sessionId: 'app-test', text: 'Test offline computer', spoken: true, revision: voice.taskRevision, computerId: 'missing' }).catch(error => error.message)
    if (typeof rejected !== 'string' || !rejected.includes('offline or unavailable')) throw new Error('A missing computer did not fail closed.')
    await page.size('phone')
    await page.open('/settings?page=computers')
    await page.sees('Connected')
    await page.press('More about', 'main')
    await page.press('Start voice task')
    await visible(id)
    await page.run('window.heardBy.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: "open the notebook by voice" }], { isFinal: true })] })')
    await visible('Nyx wants to use Notes on')
    if (await page.run('document.querySelector("dialog.call").innerText.includes("Wrong device")')) throw new Error('A different device was offered.')
    if (driver.listeners !== 0) throw new Error('Device in use before approval.')
    await page.press('Approve', dialog)
    await visible('Your notebook is ready.')
    await visible('Stop session')
    await page.shot('79-voice-task')
    await page.press('Take over', dialog)
    await until('The computer hears it', () => computer.desk.hands === 'owner')
    await page.press('Stop session', dialog)
    await until('The session ends during the call', () => computer.desk.hands === 'none' && driver.listeners === 0)
    await page.press('Hang up', dialog)
    if (await page.run('window.heardBy !== undefined || Object.keys(sessionStorage).some(k => k.startsWith("nyx.voiceComputer."))')) throw new Error('The call or computer selection remained open.')
  } finally {
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    await computer.close()
    await api('/api/computers/remove', { id })
  }
}

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openDoor } from '../../../apps/desktop/src/computer/door.js'
import { StandinDriver } from '../../../apps/desktop/tests/support/standin-driver.js'

export const title = 'She works on the desktop on her server, and the owner watches, uses it and gives it back'

export default async function ({ page, api, answer, until, folder }) {
  mkdirSync(join(folder, 'desktop'), { recursive: true })
  answer(/write the list there/, { toolCalls: [{ name: 'computer', arguments: { op: 'open', computer: 'server-desktop', apps: ['Notes'], minutes: 10, reason: 'Write the list' } }] },
    { toolCalls: [{ name: 'computer', arguments: { op: 'type', target: 't2', screen: 1, text: 'Milk' } }] }, { content: 'It is in your notes.' })
  for (const size of ['phone', 'desktop']) {
    const driver = new StandinDriver()
    const did = []
    const owner = {
      picture: async () => { const { width, height, pixels } = await driver.shoot(); return { width, height, pixels } },
      hand: async (input) => { did.push(input); driver.ears?.hand({ kind: 'press' }) },
    }
    const door = await openDoor({ path: join(folder, 'desktop/desktop.sock'), driver, owner })
    try {
      await until('Her desktop is there', async () => (await api('/api/computers')).desktop !== null)
      await page.size(size)
      await page.open('/connections')
      await page.press('Her desktop', 'main')
      await page.sees('It has no internet.')
      await page.shot('79-desktop-options')
      if ((await page.text()).includes('Let her use it')) await page.press('Let her use it')
      else await page.press('Close')
      await page.sees('Ready')
      await page.shot('79-desktop-row')

      await page.open('/?new=1')
      await page.write('Please write the list there')
      await page.sees('She wants to use Notes on her server')
      await page.press('Approve')
      await page.sees('It is in your notes.')
      await page.shot('79-desktop-chat')
      await page.press('Watch', '.talk')
      await until('Her screen', () => page.run('document.querySelector(".window img")?.naturalWidth === 800'))
      await page.sees('She is using Notes on')
      await page.shot('79-desktop-watch')
      // What changes there shows up by itself.
      const before = await page.run('document.querySelector(".window img").src.length')
      driver.spots.push({ area: { x: 200, y: 250, width: 90, height: 40 }, color: [20, 160, 90] })
      await until('The new picture', async () => await page.run('document.querySelector(".window img").src.length') !== before)

      const box = await page.run('(() => { const { left, top, width, height } = document.querySelector(".window img").getBoundingClientRect(); return { left, top, width, height } })()')
      const at = { x: Math.round(box.left + box.width * 0.4), y: Math.round(box.top + box.height * 0.3), button: 'left', clickCount: 1 }
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...at })
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...at })
      await until('The press arrives', () => did.some(({ kind, x, y }) => kind === 'click' && Math.abs(x - 320) < 4 && Math.abs(y - 180) < 4))
      await page.sees('are yours.')
      await page.shot('79-desktop-yours')
      await page.press('Escape')
      await until('The key arrives', () => did.some(({ kind, key }) => kind === 'key' && key === 'Escape'))
      await page.press('Give it back to her')
      await page.sees('She is using Notes on')
      await page.press('Stop her')
      await until('The session ends', () => door.desk.hands === 'none')
    } finally {
      await door.close()
    }
    await page.sees('Her desktop doesn\'t answer right now.')
  }
}

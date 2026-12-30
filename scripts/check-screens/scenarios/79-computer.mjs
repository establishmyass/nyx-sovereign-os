import { connectComputer, pair } from '../../../apps/desktop/src/computer/computer.js'
import { StandinDriver } from '../../../apps/desktop/tests/support/standin-driver.js'

export const title = 'A computer connects with six digits, she uses an app on it, and the owner takes over and stops her'

export default async function ({ page, api, answer, until, home }) {
  answer(/make the title bold/, { toolCalls: [{ name: 'computer', arguments: { op: 'open', computer: 'computer-79', apps: ['Notes'], minutes: 10, reason: 'Make the title bold' } }] },
    { toolCalls: [{ name: 'computer', arguments: { op: 'press', target: 'b1', screen: 1 } }] }, { content: 'I started with it.' })
  const pairing = { id: 'computer-79', key: '' }
  for (const size of ['phone', 'desktop']) {
    const driver = new StandinDriver()
    await page.size(size)
    await page.open('/settings?page=computers')
    await page.press('Connect a computer', 'main')
    await page.sees('Type these six digits.')
    await page.shot('79-digits')
    const digits = await page.run('document.querySelector(".big-code").innerText')
    Object.assign(pairing, await pair(home, digits, pairing.id))
    const computer = connectComputer({ driver, server: home, platform: 'linux', ...pairing })
    try {
      await page.sees('· Connected')
      await page.press('Done')
      await page.sees('Connected')
      await page.shot('79-connected')

      if (size === 'phone') {
        await page.open('/settings?page=computers&lang=zh')
        const { name } = (await api('/api/computers')).computers.find(pc => pc.id === pairing.id)
        await page.press(`${name} 的更多操作`, 'main')
        await page.press('选择应用')
        await page.sees('Notes')
        await page.fill('搜索应用', 'absent')
        await page.sees('没有匹配的应用。')
        await page.fill('搜索应用', 'Note')
        await page.shot('79-apps')
        await page.press('Notes')
        await page.sees('仅限 · Notes · computer-79')
        await page.shot('79-selected')
        await page.open('/?lang=en')
        await page.sees('Only · Notes · computer-79')
      } else {
        await page.press('More about', 'main')
        await page.sees('Start voice task')
        await page.press('Start a task')
      }
      await until('The draft targets the paired machine', () => page.run('document.querySelector(".composer textarea")?.value.includes("computer-79")'))
      await page.write('Please make the title bold')
      await page.sees('Nyx wants to use Notes on')
      await page.shot('79-question')
      await page.press('Approve')
      await page.sees('Nyx is using Notes on')
      await page.sees('I started with it.')
      if (driver.did.length !== 1 || driver.did[0].thing.key !== 'bold') throw new Error(`She did ${JSON.stringify(driver.did)}`)
      await page.shot('79-in-use')

      // The owner's own hand on the mouse, at the computer.
      driver.ears?.hand({ kind: 'press' })
      await page.sees('are yours.')
      await page.shot('79-yours')
      await page.press('Resume control', '.talk')
      await page.sees('Nyx is using Notes on')
      await page.press('Take over', '.talk')
      await until('The computer hears it', () => computer.desk.hands === 'owner')
      await page.press('Stop session', '.talk')
      await until('The session ends', () => computer.desk.hands === 'none' && driver.listeners === 0)
      await until('The strip is gone', async () => !(await page.text()).includes('are yours.'))
    } finally {
      await computer.close()
    }
    await page.open('/connections')
    await page.press('More about', 'main')
    await page.press('Remove')
    await page.sees('Nyx forgets its key at once.')
    await page.press('Remove')
    await until('It is gone', async () => (await api('/api/computers')).computers.length === 0)
  }

  // In the desktop app, on the computer itself.
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    const state = { canBe: true, isOn: false, line: 'connecting', missing: 'Unlock the system keyring (GNOME Keyring with libsecret or KWallet), then restart Nyx.' }
    window.nyxDesktop = { settings: async () => ({ version: '1', server: 'https://nyx.example.com', shortcut: '', shortcutWorks: false, openAtLogin: false }), notify: async () => undefined,
      computer: { state: async () => ({ ...state }), connect: async (code) => { if (!/^\\d{3} ?\\d{3}$/.test(code)) throw new Error('Type the six digits.'); Object.assign(state, { isOn: true, line: 'connected' }) }, disconnect: async () => { state.isOn = false } } }` })
  try {
    await page.open('/settings?page=computers')
    await page.sees('Unlock the system keyring')
    if ((await page.text()).includes('Connect this computer')) throw new Error('Pairing was available without a keyring.')
    await page.run('state.missing = ""')
    await page.press('Check again')
    await page.press('Enter pairing code')
    await page.fill('Six digits', '12')
    await page.press('Connect')
    await page.sees('Type the six digits.')
    await page.fill('Six digits', '123456')
    await page.shot('79-type-digits')
    await page.press('Connect')
    await page.sees('Connected. App access requires approval.')
    await page.shot('79-settings')
    await page.press('Disconnect this computer')
    await page.press('Disconnect')
    await page.press('Connect this computer')
    await page.press('Connect')
    await page.sees('Connected. App access requires approval.')
  } finally {
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }
}

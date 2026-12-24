import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { totpCode, totpStep } from '../../../packages/auth/src/totp.ts'
export const title = 'SETUP'
export default async function ({ page, wait, until }) {
  const home = mkdtempSync(join(tmpdir(), 'nyx-setup-'))
  const child = spawn(process.execPath, ['packages/cli/dist/bin.js', 'up', '--host', '127.0.0.1', '--port', '3095'], { env: { ...process.env, NYX_HOME: home, NYX_WORKSPACE: home, NYX_AUTH_TOKEN: 'another-token-for-this-check', DEEPSEEK_API_KEY: '' } })
  let said = ''; for (const s of [child.stdout, child.stderr]) s.on('data', d => { said += d })
  try {
    const link = await until('A link', () => /http:\/\/\S+setup#token=\S+/.exec(said)?.[0], 30).catch(e => { throw new Error(said.slice(-800)) })
    for (const [lang, theme] of [['zh', 'light'], ['en', 'dark']]) {
      await page.size('phone')
      await page.send('Page.navigate', { url: 'http://127.0.0.1:3095/setup' }); await wait(600)
      await page.run(`localStorage.setItem('nyx.lang','${lang}');localStorage.setItem('nyx.theme','${theme}')`); await page.shot('s-nolink-' + lang)
      await page.send('Page.navigate', { url: 'about:blank' }); await page.send('Page.navigate', { url: link.replace('localhost', '127.0.0.1') }); await wait(700); await page.shot('s-1-' + lang)
      await page.run("for (const id of ['password','again']) document.getElementById(id).value='quiet moon over water'; document.querySelector('form:not([hidden]) button[type=submit], form:not([hidden]) button').click()"); await wait(1500); await page.shot('s-2-' + lang)
    }
    const secret = await page.run("document.querySelector('#step-code').innerText.match(/(?:[A-Z2-7]{4} ?){6,}/)?.[0].replace(/\\s/g,'')")
    await page.run(`(() => { const i = document.querySelector('#step-code input'); i.value='${totpCode(secret, totpStep())}'; document.querySelector('#step-code button[type=submit], #step-code button').click() })()`); await wait(1500); await page.shot('s-3-en')
    await page.run("document.getElementById('saved').click(); [...document.querySelectorAll('#step-recovery button')].at(-1).click()"); await wait(2500); await page.shot('s-4-en')
  } finally { child.kill() }
}

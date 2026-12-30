import { join } from 'node:path'
import { startBrowserStandin } from '../../../packages/browser/tests/support/browser-standin.ts'

export const title = 'She hands a page over, the owner does there what she can\'t, and keeps sign-ins for websites'

const REASON = 'Please show the shop that you are a human.'
const TOUCH = { down: 'touchStart', move: 'touchMove', up: 'touchEnd' }
const MOUSE = { down: 'mousePressed', move: 'mouseMoved', up: 'mouseReleased' }

export default async function ({ page, api, answer, until, wait, folder }) {
  answer(/what the shop has/, { toolCalls: [{ name: 'browser', arguments: { op: 'open', url: 'https://www.shop.example/check?from=1' } }] },
    { toolCalls: [{ name: 'browser', arguments: { op: 'hand_over', reason: REASON } }] }, { content: 'Thanks. They have blue teapots.' })
  await page.size('phone')
  await page.open('/settings?page=browser')
  await page.sees('Browser unavailable.')
  await page.shot('77-none')

  const browser = await startBrowserStandin(join(folder, 'browser'))
  const near = (found, part, whole) => Math.abs(found - part * whole) < 4
  try {
    await page.press('Try again')
    await page.sees('Open a website')
    await page.press('Open a website')
    await page.fill('Address', 'https://name:password@shop.example/')
    await page.press('Open')
    await page.sees('Enter a valid web address without credentials.')
    await page.fill('Address', 'shop.example')
    await page.press('Open')
    await page.sees('shop.example')
    await page.press('Go to an address')
    await page.fill('Address', 'news.example')
    await page.press('Open')
    await page.sees('news.example')
    await page.fill('Write into the field', 'unsent text for news')
    await page.press('Back to the page before', '.keys')
    await page.sees('shop.example')
    if (await page.run('document.querySelector(".hands input").value')) throw new Error('Input followed the user to a different page.')
    await page.press('Go forward', '.keys')
    await page.sees('news.example')
    await page.press('Escape', '.keys')
    await until('Escape arrived', () => browser.hand.some(item => item.type === 'rawKeyDown' && item.key === 'Escape'))
    for (const size of ['phone', 'desktop']) {
      await page.size(size)
      await page.openArchive('browser')
      await page.write('Look what the shop has')
      await page.sees('Browser needs your attention')
      const card = await page.run('document.querySelector(".question").innerText')
      if (!card.includes(REASON) || !card.includes('shop.example') || /from=1|30 minutes|Approve/.test(card)) throw new Error(`The card says:\n${card}`)
      await page.shot('77-card')
      await page.press('Open the page')
      await page.sees(REASON)
      const place = await page.run('(() => { const { clientWidth: width, clientHeight: height } = document.querySelector(".window"); return { width, height } })()')
      await until('Her page takes the size of the screen', () => browser.size().width === place.width && page.run(`document.querySelector(".window img").naturalWidth === ${place.width}`))
      const box = await page.run('(() => { const { left, top, width, height } = document.querySelector(".window img").getBoundingClientRect(); return { left, top, width, height } })()')
      if (box.width !== place.width || Math.abs(box.height - place.height) > 2) throw new Error(`The picture has ${box.width} x ${box.height}, and its place ${place.width} x ${place.height}.`)
      await page.shot('77-page')

      const spot = ([x, y]) => ({ x: Math.round(box.left + box.width * x), y: Math.round(box.top + box.height * y) })
      const say = (what, at) => size === 'phone'
        ? page.send('Input.dispatchTouchEvent', { type: TOUCH[what], touchPoints: what === 'up' ? [] : [at] })
        : page.send('Input.dispatchMouseEvent', { type: MOUSE[what], ...at, button: 'left', buttons: what === 'up' ? 0 : 1, clickCount: 1 })
      /** Press at the first place, go to the others, and let go at the last. */
      const move = async (...places) => {
        const [first, ...others] = places.map(spot)
        await say('down', first)
        for (const at of others) { await wait(60); await say('move', at) }
        await say('up', others.at(-1) ?? first)
      }
      const arrives = (what, check) => until(what, () => browser.hand.some(check))
      const { width, height } = browser.size()

      browser.hand.length = 0
      await move([0.4, 0.3])
      await arrives('The tap', item => item.type === 'mousePressed' && item.button === 'left' && near(item.x, 0.4, width) && near(item.y, 0.3, height))
      if (size === 'phone') await move([0.5, 0.8], [0.5, 0.6], [0.5, 0.4])
      else await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...spot([0.5, 0.5]), deltaX: 0, deltaY: 200 })
      await arrives('The page moves', item => item.type === 'mouseWheel' && item.deltaY > 50)

      // The page glides on for a moment.
      for (let before = -1; before !== browser.hand.length; await wait(400)) before = browser.hand.length
      browser.hand.length = 0
      await page.press('Drag', '.keys')
      await move([0.1, 0.5], [0.5, 0.5], [0.9, 0.5])
      await arrives('Something is held', item => item.type === 'mousePressed' && near(item.x, 0.1, width))
      await arrives('It is let go at its end', item => item.type === 'mouseReleased' && near(item.x, 0.9, width))
      if (browser.hand.some(item => item.type === 'mouseWheel')) throw new Error('The page moved too.')
      await page.press('Drag', '.keys')

      browser.hand.length = 0
      await page.press('Hide what is typed')
      await page.fill('Write into the field', 'secret')
      if (await page.run('document.querySelector(".hands input").type') !== 'password') throw new Error('Everybody can read what is typed.')
      await page.press('Send', '.hands')
      await until('The words arrive', () => browser.hand.filter(item => item.type === 'keyDown').map(item => item.text).join('') === 'secret')
      if (await page.run('document.querySelector(".hands input").value') !== '') throw new Error('The words still stand there.')
      await page.press('Enter', '.keys')
      await arrives('The key', item => item.type === 'keyDown' && item.key === 'Enter')
      await page.shot('77-typed')

      await page.press('Done, go on')
      await page.sees('Browser control returned to Nyx.')
      await until('Her page has its usual size', () => browser.size().width === 1280)
      await page.shot('77-done')
      await page.press('To the chat')
      await page.sees('They have blue teapots.')
      await page.shot('77-chat')
    }

    for (const size of ['phone', 'desktop']) {
      await page.size(size)
      await page.open('/settings?page=logins')
      await page.sees('None yet.')
      await page.shot('77-no-sign-ins')
      await page.press('Add a sign-in', 'main')
      await page.fill('Website', 'shop')
      await page.fill('User name or mail address', 'sam@example.com')
      await page.fill('Password', 'quiet moon')
      await page.press('Save')
      await page.sees('Type the address of the page where you sign in')
      // The browser also notes a refusal that was meant to happen.
      page.problems.length = 0
      await page.fill('Website', 'https://www.shop.example/login')
      await page.shot('77-add')
      await page.press('Save')
      await page.sees('sam@example.com')

      await page.press('shop.example', 'main')
      await page.press('Change')
      await page.sees('New password, or empty to keep the one from before')
      if (await page.run('document.getElementById("login-password").value') !== '') throw new Error('The password came back.')
      await page.fill('Key of the authenticator app (optional)', 'JBSW Y3DP EHPK 3PXP')
      await page.shot('77-change')
      await page.press('Save')
      await page.sees('With a code')
      if (/quiet moon|JBSW/.test(JSON.stringify(await api('/api/logins')))) throw new Error('The server gives secrets out.')
      await page.shot('77-sign-ins')

      await page.press('shop.example', 'main')
      await page.press('Remove')
      await page.sees('Nyx can\'t sign in there any more.')
      await page.shot('77-remove')
      await page.press('Remove')
      await page.sees('None yet.')
    }
  } finally {
    await browser.close()
  }
}

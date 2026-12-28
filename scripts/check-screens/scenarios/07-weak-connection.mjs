export const title = 'A part of the app that doesn\'t arrive leaves no empty page'

export default async function ({ page, wait, until }) {
  await page.size('phone')
  // Without the copy that the phone keeps, as on the very first visit.
  await page.send('Network.setBypassServiceWorker', { bypass: true })
  await page.send('Network.setCacheDisabled', { cacheDisabled: true })
  await page.send('Network.setBlockedURLs', { urls: ['*/app/js/plans.js'] })
  try {
    await page.open('/')
    await wait(300)
    if (await page.run('!!document.querySelector(".composer")')) throw new Error('The app came up without one of its parts.')
    await page.send('Network.setBlockedURLs', { urls: [] })
    await until('The conversation comes back', () => page.run('!!document.querySelector(".composer textarea:not(:disabled)")'))
    await page.sees('Nyx')
    await page.shot('07-after-all')
  } finally {
    await page.send('Network.setBlockedURLs', { urls: [] })
    await page.send('Network.setBypassServiceWorker', { bypass: false })
    await page.send('Network.setCacheDisabled', { cacheDisabled: false })
    // The browser also notes what was blocked on purpose.
    page.problems.length = 0
  }
}

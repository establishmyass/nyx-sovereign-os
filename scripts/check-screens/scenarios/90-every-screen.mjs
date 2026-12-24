export const title = 'Every screen fits on a phone and on a desktop'

export default async function ({ page }) {
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    for (const [path, words] of [['/activity', 'Waiting for you'], ['/library', 'Library'], ['/nyx', 'What she may do'], ['/devices', 'This device']]) {
      await page.open(path)
      await page.sees(words)
      await page.shot(`90${path.replace('/', '-')}`)
    }
  }
}

export const title = 'The owner sees when she was backed up, and makes a copy for themselves'

export default async function ({ page }) {
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.open('/settings?page=backups')
    await page.sees('Every night on her server')
    await page.shot('80-backups')
    await page.press('Save a copy')
    await page.fill('New passphrase, at least 12 characters', 'seven quiet moons')
    await page.fill('The same again', 'seven quiet suns')
    await page.fill('Your password', 'something else')
    await page.fill('Code from your authenticator app', '000000')
    await page.press('Make the copy')
    await page.sees('The two passphrases are not the same.')
    await page.shot('81-copy')
    await page.press('Cancel')
  }
}

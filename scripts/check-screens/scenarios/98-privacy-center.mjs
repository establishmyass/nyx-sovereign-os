export const title = 'Owners can review model destinations, stop logging and search completed work'

export default async function ({page, api, until}) {
  const saved = await api('/api/models')
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.open('/settings')
    await page.press('Privacy center')
    await page.sees('Allowed destinations and content')
    await page.shot('98-privacy-center')
    await page.press('Allowed destinations and content')
    await page.sees('Block requests containing tool responses')
    await page.run(`(() => {
      const form = document.querySelector('dialog[open] form')
      form.elements.namedItem('restricted').checked = true
      form.elements.namedItem('origins').value = 'https://model.example.test'
      form.elements.namedItem('noAttachments').checked = true
      form.elements.namedItem('noToolResults').checked = true
    })()`)
    await page.shot('98-privacy-dialog')
    await page.press('Save', 'dialog')
    await until('Model controls persist', async () => {
      const {privacy} = await api('/api/models')
      return privacy.restricted && privacy.noAttachments && privacy.noToolResults && privacy.origins[0] === 'https://model.example.test'
    })
    await page.open('/settings?page=privacy')
    await page.press('Allowed destinations and content')
    await page.sees('Block requests with attached files')
    if (!await page.run(`document.querySelector('dialog[open] [name=restricted]').checked && document.querySelector('dialog[open] textarea').value==='https://model.example.test'`)) throw new Error('Model permissions did not reload')
    await page.press('Cancel', 'dialog')
    const {privacy} = await api('/api/models')
    await api('/api/models/privacy',{previous:privacy,policy:saved.privacy})
    await page.open('/library')
    await page.press('Completed work')
    await page.sees('Includes archived work.')
    await page.run(`(() => {
      const input = document.querySelector('main input[type=search]')
      input.value = 'confidential-needle-98'
      input.dispatchEvent(new Event('input',{bubbles:true}))
    })()`)
    await page.sees('No matching work.')
    if (await page.run("location.href.includes('confidential-needle-98')")) throw new Error('Search terms are in browser history')
    await page.shot('98-results-search')
  }
}

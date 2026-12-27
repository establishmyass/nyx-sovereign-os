import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const title = 'Her memory is a tree of files, with a history that leads back'

export default async function ({ page, api, wait, folder }) {
  const { id: helper } = await api('/api/crew/helper', { name: 'Marlow', job: 'Look for things.', reach: 'web', budget: '0' })
  try {
    for (const [content, category, scope] of [['My sister Mai lives in Hue', 'relationship', 'shared'], ['I like tea without sugar', 'preference', 'shared'], ['The best shop for paper is Miller', 'knowledge', `private:${helper}`]]) await api('/api/memories/save', { content, category, scope })
    for (const size of ['phone', 'desktop']) {
      await page.size(size)
      await page.open('/memory')
      await page.sees('Only Marlow')
      await page.sees('Her memory as files')
      await page.shot('45-memory-tree')

      // Somebody changes a file with an editor.
      const place = join(folder, 'home/memory/preference')
      const file = join(place, readdirSync(place).find(name => name.includes('tea')))
      writeFileSync(file, readFileSync(file, 'utf8').replace('tea without sugar', 'coffee without sugar'))
      await page.press('Read it again')
      await page.sees('I like coffee without sugar')

      await page.press('What changed')
      await page.sees('Changed in the folder by hand')
      await page.sees('Before that: I like tea without sugar')
      await page.shot('46-memory-history')
      await page.press('Take this back')
      await page.sees('I like tea without sugar')

      await page.press('My sister Mai lives in Hue')
      await page.sees('nyx://relationship/mem_')
      await page.shot('47-memory-of-one')
      await page.press('Cancel')
      await wait(200)
      if ((await page.text()).includes('I like coffee')) throw new Error('The change by hand still counts.')
    }
    await page.press('New memory')
    await page.press('Import memories')
    // The chooser opens the import form in its close handler.
    await page.sees('Open a file or a document')
    await page.run(`(() => {
      const file = document.querySelector('dialog[open] input[type=file]')
      const data = new DataTransfer()
      data.items.add(new File(['amount,term\\n1615,second copy'], '合同.csv', { type: 'text/csv' }))
      file.files = data.files
      file.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await page.sees('Extracted characters')
    await page.sees('100%')
    if ((await api('/api/memories')).memories.some(item => item.content.includes('合同.csv'))) throw new Error('The preview saved the document before confirmation.')
    await page.press('Import')
    await page.sees('second copy')
  } finally {
    for (const { id } of (await api('/api/memories')).memories) await api('/api/memories/forget', { id })
    await api('/api/crew/helper/forget', { id: helper })
  }
}

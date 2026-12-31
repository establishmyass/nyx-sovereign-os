import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const title = 'The owner attaches a picture, and she gives one back that can be opened and saved'

export default async function ({ page, api, answer }) {
  await api('/api/autonomy/preset', { id: 'ask-first' })
  const picture = readFileSync(join(import.meta.dirname, '../../../packages/web/app/icons/icon-512.png')).toString('base64')
  answer(/Make this smaller/,
    { toolCalls: [{ name: 'attached_file', arguments: { number: 1 } }] },
    { toolCalls: [{ name: 'fs_write', arguments: { path: 'attached/what-i-did.txt', content: 'I made it smaller.' } }] },
    { toolCalls: [{ name: 'file_show', arguments: { path: 'attached/the food truck.png' } }, { name: 'file_show', arguments: { path: 'attached/what-i-did.txt' } }] },
    { content: 'Here it is, half as large. The other file says how I did it.' })
  for (const size of ['phone', 'desktop']) {
    const chat = `files-${size}`
    await page.size(size)
    await api('/api/messages', { sessionId: chat, text: 'Make this smaller', attachments: [{ kind: 'image', mimeType: 'image/png', filename: 'the food truck.png', dataBase64: picture }] })
    await page.open(`/?chat=${chat}`)
    await page.sees('Nyx wants to change a file in the workspace.')
    await page.sees('attached/what-i-did.txt')
    await page.press('Approve', '.question:not(.answered)')
    await page.sees('half as large')
    await page.sees('what-i-did.txt')
    if (!await page.run('(async () => { const image = document.querySelector(".made.file img"); await image.decode(); return image.naturalWidth > 0 })()')) throw new Error('The picture on the card doesn\'t show.')
    if ((await page.text()).includes('Related memories')) throw new Error('How she gets at the file stands there as something that she remembered.')
    await page.shot('65-files')
    const saved = await page.run('fetch(document.querySelector(".made.file .icon").href).then(answer => answer.headers.get("content-disposition"))')
    if (!saved.startsWith('attachment; filename="the food truck.png"')) throw new Error(`Saving gives ${saved}`)
  }
}

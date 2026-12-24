export const title = 'A plain yes answers her question, and the owner changes a message and names a chat'

export default async function ({ page, answer, wait }) {
  answer(/make a folder/, { toolCalls: [{ name: 'bash_exec', arguments: { command: 'mkdir -p holiday && ls' } }] }, { content: 'The folder **holiday** is there.' })
  answer(/capital of Texas/, { content: 'Austin.' })
  answer(/capital of Utah/, { content: 'Salt Lake City.' })
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.open('/?new=1')
    await page.write('Please make a folder for our holiday')
    await page.sees('She waits until')
    await page.shot('30-question')
    // Long enough to have read it.
    await wait(1600)
    await page.write('yes')
    await page.sees('The folder holiday is there')
    await page.shot('31-typed-yes')

    await page.open('/?new=1')
    await page.write('What is the capital of Texas?')
    await page.sees('Austin.')
    await page.press('Change this message')
    await page.sees('Changing your last message')
    await page.shot('32-change')
    await page.fill('Message Nyx', 'What is the capital of Utah?')
    await page.press('Send')
    await page.sees('Salt Lake City.')
    if ((await page.text()).includes('Austin.')) throw new Error('The old answer still stands there.')
    await page.press('Answer again')
    await wait(500)
    await page.sees('Salt Lake City.')
    if (size === 'phone') await page.press('Your chats')
    await page.press('More about "What is the capital of Texas?"')
    await page.fill('Name', 'Capitals')
    await page.shot('33-this-chat')
    await page.press('Save the name')
    await page.sees('Capitals')
    if (size === 'phone') await page.press('Close the list')
    await page.shot('34-named')
  }
}

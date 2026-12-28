export const title = 'A plain yes approves the request. Edit, rename and remove a conversation from history.'

export default async function ({ page, api, answer, wait, until }) {
  answer(/make a folder/, { toolCalls: [{ name: 'bash_exec', arguments: { command: 'mkdir -p holiday && ls' } }] }, { content: 'The folder **holiday** is there.' })
  answer(/capital of Texas/, { content: 'Austin.' })
  answer(/capital of Utah/, { content: 'Salt Lake City.' })
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.openArchive('yes')
    await page.write('Please make a folder for our holiday')
    await page.sees('Approval expires at')
    await page.shot('30-question')
    // Long enough to have read it.
    await wait(1600)
    await page.write('yes')
    await page.sees('The folder holiday is there')
    await page.shot('31-typed-yes')

    const id = await page.openArchive('capitals')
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
    await page.press('More about this chat')
    await page.shot('33-this-chat')
    await page.press('Rename')
    await page.fill('Name', 'Capitals')
    await page.press('Save')
    await page.sees('Capitals')
    await page.shot('34-named')

    // Back to Nyx, then into the renamed history entry on either form factor.
    await page.press('Back')
    await page.press('Conversation options', 'main')
    await page.press('History')
    await page.press('Capitals', 'main nav.chats')
    const checkArchive = async () => {
      await page.sees('Archived messages')
      await page.sees('Salt Lake City.')
      if (!await page.run(`new URLSearchParams(location.search).get("chat") === ${JSON.stringify(id)} && !document.querySelector(".composer textarea")`)) throw new Error('Expected the selected history entry in read-only mode.')
    }
    await checkArchive()

    // A word in the message body also finds the archive from the bot menu.
    await page.press('Return to bot')
    if (size === 'phone') await page.press('Menu', 'main')
    await page.fill('Search bots and messages', 'Utah')
    await page.press('Capitals', '#menu .search-results')
    await checkArchive()
    await page.press('More about this chat')
    await page.press('Delete')
    await page.sees('Delete this chat?')
    await page.press('Delete')
    await until('Nyx opens after deletion', () => page.run('location.pathname + location.search === "/" && !!document.querySelector(".composer textarea")'))
    if ((await api('/api/home')).chats.some(chat => chat.id === id)) throw new Error('The deleted archive is still in history.')
  }
}

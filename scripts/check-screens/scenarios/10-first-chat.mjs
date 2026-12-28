export const title = 'The first chat, a step she takes, and what comes to her mind'

export default async function ({ page, api, answer }) {
  await api('/api/memories/save', { content: 'My mother Lan loves orchids. Her birthday is March 3.', category: 'relationship' })
  answer(/get my mother/, {
    reasoning: 'Lan loves orchids.',
    content: 'An orchid, clearly. Three ideas for **Lan**:\n\n1. A white moth orchid, easy to care for\n2. A visit to an orchid show together\n3. A book on growing them\n\n| Idea | Price |\n| --- | --- |\n| Orchid | about $35 |\n| Show | about $20 each |\n\nWant me to remind you a week before March 3?',
  })
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.openArchive('first_answer')
    await page.sees('Ask me something')
    await page.shot('10-welcome')
    await page.write('What could I get my mother for her birthday?')
    await page.sees('Want me to remind you')
    await page.sees('Related memories')
    await page.press('Related memories')
    await page.sees('My mother Lan loves orchids')
    await page.shot('11-first-answer')
  }
}

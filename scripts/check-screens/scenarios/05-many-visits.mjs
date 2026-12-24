export const title = 'Many visits leave no line open that a message would wait for'

export default async function ({ page, answer }) {
  answer(/still there/, { content: 'Yes, I am here.' })
  await page.size('desktop')
  for (let visit = 0; visit < 9; visit += 1) await page.open(visit % 2 === 0 ? '/activity' : '/')
  await page.open('/?new=1')
  await page.write('Are you still there?')
  await page.sees('Yes, I am here.')
}

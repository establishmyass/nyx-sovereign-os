export const title = 'Review one private trial answer, separately from the failure that prompted it'

export default async function ({ page, answer, api, until }) {
  answer(/Inspect the export mistake/,
    { toolCalls: [{ name: 'memory_remember', arguments: { content: 'Export the March table', category: 'knowledge', replaces: 'absent-table' } }] },
    { toolCalls: [{ name: 'memory_learn', arguments: { rule: 'Check table widths before export.', from: 'mistake', quote: 'There is no memory "absent-table"', fits: 'table layout' } }] },
    { content: 'Could not find the previous table.' })
  answer(/Check this table layout/, { content: 'Widths verified. <b>Plain text</b>' })
  await page.size('desktop')
  const source = await page.openArchive('lesson-source')
  await page.write('Inspect the export mistake and remember how to avoid it')
  await page.sees('Could not find the previous table.')
  await page.open('/memory')
  await page.press('Test a lesson')
  await page.fill('Should apply', 'check table layout')
  await page.fill('Should not apply', 'prepare a meal')
  await page.press('Check examples')
  await page.sees('Only the intended example matched.')
  await page.press('Try on one task')
  await page.sees('Waiting for one matching task')
  await page.size('phone')
  await page.openArchive('lesson-test')
  await page.write('Check this table layout')
  await page.sees('Widths verified.')
  await until('The result is linked without copying the trial conversation', async () => {
    const record = (await api('/api/learned')).review.find(item => item.hasAnswer)
    return record?.chat === source && !record.trialChat && !JSON.stringify(record).includes('Widths verified')
  })
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.open('/memory')
    await page.sees('Trial used · now off')
    if ((await page.text()).includes('Use for 90 days')) throw new Error('An unreviewed answer must not offer immediate adoption.')
    await page.press('View trial answer')
    await page.sees('Widths verified. <b>Plain text</b>')
    await page.shot('36-trial-answer')
    await page.sees('Use for 90 days')
    await page.press(size === 'phone' ? 'Close' : 'Use for 90 days')
  }
  const rule = 'Check table widths before export.'
  await until('Reviewed lesson adopted', async () => (await api('/api/learned')).rules.some(item => item.rule === rule))
  const learned = (await api('/api/learned')).rules.find(item => item.rule === rule)
  await api('/api/learned/switch', { id: learned.id, on: false })
}

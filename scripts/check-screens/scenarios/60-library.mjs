export const title = 'She makes a dashboard over a tracker, and the owner ticks, adds and shares'

const day = back => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10)

export default async function ({ page, api, answer, until }) {
  const items = async () => (await api('/api/library')).items
  for (const size of ['phone', 'desktop']) {
    for (const item of await items()) await api('/api/library/delete', { id: item.id })
    await page.size(size)
    await page.open('/library')
    // Files from earlier tasks can remain even with no trackers or pages.
    const remaining = await api('/api/library')
    if (remaining.items.length) throw new Error('Trackers or pages remain after deletion.')
    await page.sees(remaining.files.length ? 'Workspace files' : remaining.deliveries.length ? 'Delivered versions' : 'Nothing here yet')
    await page.press('New tracker')
    await page.shot('60-ideas')
    await page.press('Something else')
    await page.fill('Name', 'Books')
    await page.fill('Column', 'Title')
    await page.press('Add a column')
    await page.shot('61-columns')
    await page.press('Create')
    await page.sees('Nothing in it yet')
    await page.press('Add')
    await page.fill('Title', 'Dune')
    await page.shot('62-row')
    await page.press('Add')
    await page.sees('Dune')

    answer(/Track my runs/,
      { toolCalls: [{ name: 'tracker_make', arguments: {
        title: 'Runs',
        columns: [{ name: 'Day', type: 'date' }, { name: 'Route', type: 'text' }, { name: 'Distance', type: 'number', unit: 'km', total: 'sum', goal: 50 }, { name: 'Outside', type: 'check' }],
        rows: [['The river', 5, 9], ['Around the block', 3, 7], ['The hill behind the school and back', 8, 4], ['The river', 6, 2], ['Treadmill', 4, 0]].map(([Route, Distance, back]) => ({ Day: day(back), Route, Distance, Outside: Route !== 'Treadmill' })),
      } }] },
      { content: 'Your five runs are in. You are at 26 of 50 km.' })
    await page.openArchive('tracker')
    await page.write('Track my runs: 5, 3, 8, 6 and 4 km. I want to reach 50.')
    await page.sees('Tracker in your library')
    await page.shot('63-in-the-chat')
    const runs = (await items()).find(item => item.title === 'Runs')
    await page.press('Runs', '.messages')
    await page.sees('of 50 km')
    await page.shot('64-tracker')
    await page.press('More')
    await page.press('Name and columns')
    await page.press('Remove this column')
    await page.press('Save')
    await page.sees('Take away 5 cells?')
    await page.shot('64b-take-away')
    await page.press('Cancel')
    await page.sees('of 50 km')

    answer(/dashboard for my runs/,
      { toolCalls: [{ name: 'artifact_publish', arguments: { title: 'Running this month', kind: 'html-dashboard', uses: [runs.id], content: '<h1>Running this month</h1><p id="sum"></p><div id="bars"></div><p><a href="https://example.com/training">A plan for the next weeks</a></p><script>const rows = nyx.trackers.Runs.rows; document.getElementById("sum").textContent = rows.reduce((sum, row) => sum + row.Distance, 0) + " km in " + rows.length + " runs"; for (const row of rows) { const bar = document.createElement("div"); bar.textContent = row.Route + ", " + row.Distance + " km"; bar.style = "margin:8px 0;padding:8px 12px;border-radius:8px;background:var(--gold);color:var(--bg);width:" + (30 + row.Distance * 8) + "%"; document.getElementById("bars").append(bar) }</script>' } }] },
      { content: 'Here it is. It always shows the newest runs.' })
    await page.openArchive('dashboard')
    await page.write('Make a dashboard for my runs')
    await page.sees('Page in your library')
    await page.press('Running this month', '.messages')
    await until('The page is there', async () => (await page.run('document.querySelector(".stage iframe")?.getBoundingClientRect().height ?? 0')) > 300)
    await page.shot('65-dashboard')
    await page.press('More')
    await page.shot('66-more')
    await page.press('Share')
    await page.sees('It also shows your tracker "Runs"')
    await page.press('Make the link')
    await page.sees('Your link')
    await page.shot('67-link')
    await page.press('Done')
    // The way there is on the Memory page.
    await page.open('/memory')
    await page.press('Library', 'main')
    await page.sees('Shared')
    await page.shot('68-library')
  }
}

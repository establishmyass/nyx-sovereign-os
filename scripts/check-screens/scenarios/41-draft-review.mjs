export const title = 'Check a possible duplicate before approval and keep older drafts available to their owner'

export default async function ({ page, until }) {
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.open('/activity')
    await page.run(`import('/app/js/drafts.js').then(({ draftCard }) => {
      const original = window.fetch
      window.decisions = []
      window.fetch = (path, options) => {
        if (path !== '/api/drafts/decide') return original(path, options)
        const body = JSON.parse(options.body)
        window.decisions.push(body)
        return Response.json({ draft: { id: body.id, status: 'executed' } })
      }
      const holder = document.createElement('section')
      holder.id = 'pending-fixture'
      Object.assign(holder.style, {position: 'fixed', inset: '10px', overflow: 'auto', zIndex: 100, background: 'Canvas'})
      const common = { kind:'mail:send', status:'pending', title:'Reservation', payloadJson:JSON.stringify({to:'guest@example.invalid',subject:'Reservation',text:'Confirm the time.'}) }
      holder.append(draftCard({...common, id:'recheck', bot:'ledger', requiresReview:true}),
                    draftCard({...common, id:'older', bot:null}))
      document.body.append(holder)
    })`)
    await page.sees('Earlier draft')
    await page.sees('The earlier action may have taken effect')
    const button = '#pending-fixture .draft:first-child'
    await page.press('Send',button)
    await page.sees('Did you check the earlier action?')
    await page.press('Cancel','dialog')
    await until('dismissed review', () => page.run('!document.querySelector("dialog[open]")'))
    if (await page.run('window.decisions.length')) throw new Error('Cancel submitted a draft.')
    await page.press('Send',button)
    await page.press('I checked · Proceed','dialog')
    await until('one explicitly reviewed decision', () => page.run('window.decisions.length===1 && window.decisions[0].reviewed===true && window.decisions[0].id==="recheck"'))
    await page.sees('Sent.')
    await page.open('/')
  }
}

export const title = 'Keep the draft unsent, then send only the edited result to the chosen bot on phone and desktop'

export default async function ({page,api,answer,until,model}) {
  const call = (name,args) => ({ toolCalls:[{name,arguments:args}] })
  const title = 'Review meeting 99'
  answer(/Work on Review meeting 99/,call('goal_start',{title,wish:'Give a short meeting recap.'}),{content:'Working.'})
  answer(/\[Goal\] "Review meeting 99"/,call('goal_update',{state:'done',text:'The meeting ended at noon. Private source marker ORCHID9281.'}),{content:'Done.'})
  answer(/\[Goal check\] "Review meeting 99"/,{content:'MET: the time is in the recap.'})
  await api('/api/messages',{text:'Work on '+title,sessionId:'app-result99'})
  await until('A result is in the library',async()=> (await api('/api/library/results',{search:title})).items.length>0)
  for (const size of ['phone','desktop']) {
    const { id } = await api('/api/crew/helper', {name:'Review '+size,job:'Review work.',reach:'web',budget:1})
    const session = 'app-with-'+id+'--main'
    const excerpt = 'Reviewed excerpt '+size+' · 已核对'
    const untouched = size==='phone' ? 'desktop' : 'phone'
    answer(new RegExp('Reviewed excerpt '+size),{content:'Excerpt arrived on '+size+'.'})
    const before = model.requests.length
    await page.size(size)
    await page.open('/library?results')
    await page.run(`sessionStorage.setItem('nyx.draft.${session}','My unsent instructions')`)
    await page.sees('Continue with another bot')
    await page.run(`[...document.querySelectorAll('main section')].find(e=>e.textContent.includes('Review meeting 99') && e.querySelector('button.small:last-child'))?.querySelector(':scope > button.small')?.click()`)
    await page.sees('Open draft')
    await page.run(`(() => {
      const form = document.querySelector('dialog[open] form')
      form.elements.namedItem('target').value = '@${id}'
      const text = form.elements.namedItem('result')
      if (!text.value.includes('ORCHID9281')) throw new Error('Source result was missing')
      text.value = ${JSON.stringify(excerpt)}
    })()`)
    await page.shot('99-review-draft')
    await page.press('Open draft','dialog')
    await page.sees('result.txt')
    if (!await page.run(`location.search==='?bot=${id}' && [...document.querySelectorAll('textarea')].some(x=>x.value==='My unsent instructions')`)) throw new Error('Wrong bot or lost draft')
    if ((await api('/api/runs?sessionId='+session)).runs.length) throw new Error('Unexpected message to the other bot')
    if (await page.run("JSON.stringify(sessionStorage).includes('Reviewed excerpt')")) throw new Error('Transfer persisted')
    await page.shot('99-bot-draft')
    if (model.requests.length!==before) throw new Error('Opening a draft called a model')
    await page.press('Send', '.composer')
    await page.sees('Excerpt arrived on '+size+'.')
    const runs = (await api('/api/runs?sessionId='+session)).runs
    if (runs.length!==1 || model.requests.length!==before+1) throw new Error('Expected exactly one delivery')
    const request = model.requests.at(-1)
    const sent = JSON.stringify(request)
    if (sent.includes('ORCHID9281') || sent.includes('Reviewed excerpt '+untouched)) throw new Error('Unselected data reached the model')
    const user = request.messages.findLast(m=>m.role==='user')
    const body = user?.content
    // Nyx appends private context after the document. Check the document boundary and the whole outgoing request.
    const attached = typeof body==='string' && /My unsent instructions\n\n\[Attached Document: result\.txt \([^\n)]+\)\]\n([^\n]*)(?:\n\n\[What you know already,|$)/u.exec(body)
    if (!attached || attached[1]!==excerpt || sent.split(excerpt).length!==2) throw new Error('Expected owner instructions and one document excerpt')
    await page.open('/?bot='+id)
    await page.sees('Excerpt arrived on '+size+'.')
    if (await page.run("!!document.querySelector('.composer textarea')?.value || document.querySelector('.composer')?.textContent.includes('result.txt')")) throw new Error('Sent attachment or draft was restored')
    if (model.requests.length!==before+1) throw new Error('Reopening the target made another request')
  }
}

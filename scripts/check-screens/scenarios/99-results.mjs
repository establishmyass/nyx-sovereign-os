export const title = 'Prepare an edited result as an attachment in a separate bot without sending or replacing a draft'

export default async function ({page,api,answer,until}) {
  const { id } = await api('/api/crew/helper', {name:'Review desk',job:'Review work.',reach:'web',budget:1})
  const session = 'app-with-'+id+'--main'
  const call = (name,args) => ({ toolCalls:[{name,arguments:args}] })
  const title = 'Review meeting 99'
  answer(/Work on Review meeting 99/,call('goal_start',{title,wish:'Give a short meeting recap.'}),{content:'Working.'})
  answer(/\[Goal\] "Review meeting 99"/,call('goal_update',{state:'done',text:'The meeting ended at noon.'}),{content:'Done.'})
  answer(/\[Goal check\] "Review meeting 99"/,{content:'MET: the time is in the recap.'})
  await api('/api/messages',{text:'Work on '+title,sessionId:'app-result99'})
  await until('A result is in the library',async()=> (await api('/api/library/results',{search:title})).items.length>0)
  for (const size of ['phone','desktop']) {
    await page.size(size)
    await page.open('/library?results')
    await page.run(`sessionStorage.setItem('nyx.draft.${session}','My unsent instructions')`)
    await page.sees('Continue with another bot')
    await page.run(`[...document.querySelectorAll('main section')].find(e=>e.textContent.includes('Review meeting 99') && e.querySelector('button.small:last-child'))?.querySelector(':scope > button.small')?.click()`)
    await page.sees('Open draft')
    await page.run(`(() => {
      const form = document.querySelector('dialog[open] form')
      form.elements.namedItem('target').value = '@${id}'
      form.elements.namedItem('result').value = 'Reviewed excerpt'
    })()`)
    await page.shot('99-review-draft')
    await page.press('Open draft','dialog')
    await page.sees('result.txt')
    if (!await page.run(`location.search==='?bot=${id}' && [...document.querySelectorAll('textarea')].some(x=>x.value==='My unsent instructions')`)) throw new Error('Wrong bot or lost draft')
    if ((await api('/api/runs?sessionId='+session)).runs.length) throw new Error('Unexpected message to the other bot')
    if (await page.run("JSON.stringify(sessionStorage).includes('Reviewed excerpt')")) throw new Error('Transfer persisted')
    await page.shot('99-bot-draft')
  }
}

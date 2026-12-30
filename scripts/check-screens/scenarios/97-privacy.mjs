export const title = 'Private notifications, hidden chats, offline controls and cleanup after a revoked session'

export default async function ({ page, home, answer, until }) {
  await page.size('desktop')
  await page.open('/')
  await page.run(`(async () => {
    localStorage.setItem('nyx.lang', 'en')
    localStorage.removeItem('nyx.offline')
    await NyxDb.setCache('/api/activity', { questions: [{ code: 'obsolete approval' }] })
    await NyxDb.setCache('device-test', { paired: true })
  })()`)
  // A stand-in for Electron's notification bridge. No system notification leaves the test.
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.notices = []; window.nyxDesktop = { notify: async alert => window.notices.push(alert) }',
  })
  let session
  try {
    session = await page.openArchive('private')
    answer(/Read the private test note/, { content: 'Confidential reply 97' })
    await page.write('Read the private test note')
    await page.sees('Confidential reply 97')
    await until('The generic desktop notice links back to the right conversation', () => page.run(`
      notices.some(item => item.title === 'Nyx' && item.body === 'Open Nyx to see the update.' && item.url === '/?chat=${session}')
    `))
    if (await page.run('JSON.stringify(notices).includes("Confidential")')) throw new Error('A private reply reached the OS.')
  } finally {
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }

  const path = `/api/conversation?sessionId=${session}`
  await until('Only the reading copy remains', () => page.run(`(async () => {
    const cached = await NyxDb.getCache('${path}')
    return cached?.messages.some(m => m.content === 'Confidential reply 97') &&
      !cached.questions && !cached.learned && !(await NyxDb.getCache('/api/activity'))
  })()`))
  // Simulate the page lifecycle events around a back/forward cache entry, including a top-layer dialog.
  if (!await page.run(`(() => {
    const dialog = document.body.appendChild(document.createElement('dialog'))
    dialog.textContent = 'Private prompt'
    dialog.showModal()
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
    const hidden = [dialog, document.querySelector('.messages')].every(el => getComputedStyle(el).visibility === 'hidden')
    dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    dialog.remove()
    return hidden && getComputedStyle(document.querySelector('.messages')).visibility === 'visible'
  })()`)) throw new Error('Background cover did not conceal the dialog and chat or failed to restore them.')

  if (!await page.run(`import('/app/js/markdown.js').then(({markdown}) => {
    const content = markdown('[unsafe](https://user:private@example.test/) [s1] [mail](mailto:x@example.test?subject=x%0aBcc:other) [safe](https://example.test/)', new Map([['s1', 'https://s:private@example.test/']]))
    const links = content.querySelectorAll('a')
    return links.length === 1 && links[0].textContent === 'safe' && links[0].rel.includes('noreferrer') && !content.textContent.includes('private')
  })`)) throw new Error('Unsafe Markdown link was clickable or disclosed URL credentials.')

  await page.open('/settings')
  await page.sees('Keep chats offline on this device')
  await page.run(`document.querySelector('[aria-label="Keep chats offline on this device"]').click()`)
  await until('Local reading copies are gone while device keys remain', () => page.run(`(async () =>
    !(await NyxDb.cacheKeys()).some(key => key.startsWith('/api/')) && (await NyxDb.getCache('device-test'))?.paired
  )()`))
  await page.shot('97-offline')
  await page.open(`/?chat=${session}`)
  await page.sees('Confidential reply 97')
  if (await page.run(`NyxDb.getCache('${path}')`)) throw new Error('Viewing a chat recreated an opted-out reading copy.')

  // Remove the temporary fixture session from this tab only. A 401 must not fall back to an old chat.
  const cookie = (await page.send('Network.getCookies', { urls: [home] })).cookies.find(item => item.name === 'nyx_session')
  if (!cookie) throw new Error('Expected an authenticated temporary owner.')
  try {
    await page.run(`sessionStorage.setItem('nyx.draft.test', 'private'); sessionStorage.setItem('unrelated', 'keep'); localStorage.removeItem('nyx.offline')`)
    await page.run(`NyxDb.addToOutbox({clientKey:'recover-97',sessionId:'app-main',createdAt:Date.now(),text:'Private unsent draft 97',attachments:[]})`)
    await page.run(`(async () => {
      const db = await new Promise(resolve => {
        const request = indexedDB.open('nyx-pending')
        request.onsuccess = () => resolve(request.result)
      })
      try {
        const tx = db.transaction('sealed', 'readwrite')
        const store = tx.objectStore('sealed')
        const row = await new Promise(resolve => { const q = store.get('recover-97'); q.onsuccess = () => resolve(q.result) })
        if (!(row.data instanceof ArrayBuffer) || Object.keys(row).sort().join() !== 'clientKey,data,iv,wrapped' ||
          new TextDecoder().decode(row.data).includes('Private unsent draft 97')) throw Error('Unsealed message on disk.')
        // Neither a stale envelope after restoring a server nor a damaged row can hide a good draft.
        store.put({ ...row, clientKey: 'a-stale-97', wrapped: 'obsolete' })
        store.put({ ...row, clientKey: 'b-broken-97' })
        await new Promise(resolve => { tx.oncomplete = resolve })
      } finally { db.close() }
    })()`)
    await page.send('Network.deleteCookies', { url: home, name: cookie.name })
    await page.run(`void import('/app/js/api.js').then(({ call }) => call('/api/home')).catch(() => undefined)`)
    await page.sees('Welcome back')
    await until('Signed-out sessions clear only Nyx drafts and remove the device database', () => page.run(`(async () =>
      !sessionStorage.getItem('nyx.draft.test') && sessionStorage.getItem('unrelated') === 'keep' &&
      !(await indexedDB.databases()).some(db => db.name === 'nyx')
    )()`))
  } finally {
    await page.send('Network.setCookie', { url: home, name: cookie.name, value: cookie.value, httpOnly: true, sameSite: 'Strict' })
    await page.run('sessionStorage.removeItem("unrelated")')
  }
  await page.open('/')
  await page.sees('Private unsent draft 97')
  await page.sees('Sign-in changed. Check this message before sending.')
  await page.sees('Some pending messages could not be unlocked on this device.')
  await page.run(`(async () => {
    const rows = await NyxDb.outbox()
    if (rows.length !== 1 || rows[0].clientKey !== 'recover-97' || !rows[0].problem) throw Error('Wrong draft was recovered.')
    await NyxDb.wipe(true)
    if ((await NyxDb.outbox()).length !== 0) throw Error('Signing out left pending messages behind.')
  })()`)
}

import { strictEqual } from 'node:assert'

export const title = 'Settings preserve the chosen time zone and restore rejected values'

export default async function ({ page, api, until }) {
  const original = (await api('/api/nyx')).quietHours
  try {
    await api('/api/nyx/quiet-hours', { startHour: 22, endHour: 6, timeZone: 'Asia/Shanghai' })
    await page.open('/settings?page=quiet')
    await page.sees('Asia/Shanghai')
    await page.fill('Quiet from', '21')
    await page.fill('Quiet until', '8')
    await until('Both edits were accepted', async () => {
      const { quietHours } = await api('/api/nyx')
      return quietHours.startHour === 21 && quietHours.endHour === 8
    })
    strictEqual((await api('/api/nyx')).quietHours.timeZone, 'Asia/Shanghai')
    await page.run(`(async () => {
      const { switchRow, textRow } = await import('/app/js/parts.js')
      let writes = 0
      const end = Promise.withResolvers()
      const field = switchRow({ title: 'Test', on: false, change: async () => { writes++; await end.promise } }).querySelector('input')
      document.body.append(field)
      field.click()
      field.click()
      if (writes !== 1 || !field.disabled || field.getAttribute('aria-busy') !== 'true') throw Error('Two preference writes are in flight.')
      end.reject(new Error('Offline'))
      await new Promise(done => setTimeout(done))
      if (field.checked || field.disabled || field.hasAttribute('aria-busy')) throw Error('Rejected switch kept the wrong value.')
      field.remove()
      const name = textRow({ title: 'Test', id: 'test', value: 'First', change: () => { throw Error('Not saved') } }).querySelector('input')
      name.value = 'Second'
      name.dispatchEvent(new Event('change'))
      await new Promise(done => setTimeout(done))
      if (name.value !== 'First') throw Error('Rejected field kept the wrong value.')
      const original = window.fetch
      window.fetch = (url, init) => url === '/api/auth/devices'
        ? Promise.resolve(Response.json({ ok: false, error: 'Could not fetch devices.' }, { status: 500 }))
        : original(url, init)
      const { devicesPage } = await import('/app/js/security.js')
      document.body.append(...devicesPage(() => false))
    })()`)
    await page.sees('Could not load devices')
    strictEqual(await page.run('location.pathname'), '/settings')
  } finally {
    await api('/api/nyx/quiet-hours', original)
    await page.open('/settings')
  }
}

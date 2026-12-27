export const title = 'Everything on the five main pages can be reached and seen with the keyboard alone'

const PAGES = ['/', '/helpers', '/memory', '/connections', '/settings', '/settings?page=permissions', '/settings?page=look']

export default async function ({ page, until }) {
  const key = async (name, code) => { for (const type of ['rawKeyDown', ...(name === 'Enter' ? ['char'] : []), 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, ...(name === 'Enter' ? { text: '\r' } : {}) }) }
  await page.size('desktop')
  for (const path of PAGES) {
    await page.open(path)
    await page.run('document.activeElement?.blur()')
    const seen = new Set()
    for (let i = 0; i < 60; i += 1) {
      await key('Tab', 9)
      const at = await page.run(`(() => {
        const el = document.activeElement
        if (el === document.body) return undefined
        const holder = [el, el.closest('.pick, .switch, .row, .search, .box, .day-row label')].filter(Boolean)
        const box = el.getBoundingClientRect()
        return { name: (el.getAttribute('aria-label') ?? el.innerText ?? '').trim().slice(0, 60) || el.tagName, isMarked: holder.some(item => getComputedStyle(item).outlineStyle !== 'none' || getComputedStyle(item).boxShadow !== 'none'), isThere: box.width > 0 && box.bottom > 0 && box.top < innerHeight, isMain: document.getElementById('screen').contains(el) }
      })()`)
      if (at === undefined) continue
      if (!at.isThere) throw new Error(`${path}: "${at.name}" has the keyboard and is nowhere to be seen.`)
      if (!at.isMarked) throw new Error(`${path}: nothing marks "${at.name}" when it has the keyboard.`)
      if (at.isMain) seen.add(at.name)
    }
    if (seen.size === 0) throw new Error(`${path}: the keyboard reaches nothing on the page.`)
  }
  await page.open('/')
  await page.run('[...document.querySelectorAll(".place")].find(link => link.pathname === "/memory").focus()')
  await key('Enter', 13)
  await until('The Memory page', () => page.run('location.pathname === "/memory"'))
}

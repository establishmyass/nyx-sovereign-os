export const title = 'She feels the mouse and the finger, looks where they are, and says nothing about it'

export default async function ({ page, until, wait }) {
  await page.clearTestMain()
  const read = expression => page.run(`(() => { const face = document.querySelector('.hero .face'); return ${expression} })()`)
  const felt = what => until(`She feels: ${what}`, async () => await read('face.dataset.felt') === what, 3)
  const mouse = (type, x, y, buttons = 0, timestamp) => page.send('Input.dispatchMouseEvent', { type, x, y, buttons, timestamp, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 })
  const touch = (type, x, y, timestamp) => page.send('Input.dispatchTouchEvent', { type, timestamp, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] })
  for (const size of ['phone', 'desktop']) {
    const isPhone = size === 'phone'
    await page.size(size)
    await page.open('/')
    await until('Her face', () => read('face !== null'))
    const { x, y } = await read('(({ left, top, width, height }) => ({ x: left + width / 2, y: top + height / 2 }))(face.getBoundingClientRect())')
    const down = at => isPhone ? touch('touchStart', x, y, at) : mouse('mousePressed', x, y, 1, at)
    const up = at => isPhone ? touch('touchEnd', x, y, at) : mouse('mouseReleased', x, y, 0, at)
    const poke = async at => { await down(at); await up(at === undefined ? undefined : at + 0.05) }

    await poke()
    await felt('poke')
    await wait(1400)
    // A double tap must be <300 ms. Set input timestamps so CDP round trips and
    // screenshot encoding on a busy host do not become part of the gesture.
    const first = Date.now() / 1000
    await poke(first)
    await poke(first + 0.16)
    await felt('jump')
    await page.shot('57d-jump')
    await poke(first + 0.32)
    await felt('blush')
    await poke(first + 0.48)
    await poke(first + 0.64)
    await felt('dizzy')
    await page.shot('57e-dizzy')
    await wait(1600)
    await down()
    await felt('hold')
    if (!await read('face.classList.contains("fx-press")')) throw new Error('She isn\'t pressed flat.')
    await page.shot('57f-pressed')
    await up()
    await felt('let-go')
    await wait(900)
    if (isPhone) await down()
    for (let i = 0; i < 9; i += 1) {
      const at = x + (i % 2 === 0 ? -34 : 34)
      if (isPhone) await touch('touchMove', at, y)
      else { await mouse('mouseMoved', x, y); await mouse('mouseMoved', at, y) }
    }
    await felt('pat')
    await page.shot('57g-stroked')
    if (isPhone) await up()
    if (await page.run('location.pathname + location.search') !== '/') throw new Error('A hand on her led somewhere else.')

    if (!isPhone) {
      const look = async (px, py) => { await mouse('mouseMoved', px, py); await wait(120); return read('[parseFloat(face.style.getPropertyValue("--look-x")), parseFloat(face.style.getPropertyValue("--look-y"))]') }
      const [left, above] = await look(5, 5)
      const [right, below] = await look(1355, 855)
      if (!(left < -1 && above < 0 && right > 1 && below > 1)) throw new Error(`Her eyes went ${[left, above, right, below]}`)
    }
    const words = await page.run('document.querySelector(".hero").innerText.trim()')
    if (words !== 'Nyx') throw new Error(`Beside her stands: ${words}`)

    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    try {
      await wait(1400)
      await poke()
      await wait(100)
      const moving = await read('[...face.querySelectorAll("*")].filter(part => getComputedStyle(part).animationName !== "none").length + face.querySelectorAll(".face-sign").length')
      if (moving > 0) throw new Error(`${moving} parts still move.`)
      if (await read('face.dataset.expression') !== 'wink') throw new Error('She feels nothing any more.')
    } finally {
      await page.send('Emulation.setEmulatedMedia', { features: [] })
    }
  }
}

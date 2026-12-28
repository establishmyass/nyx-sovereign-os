import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const title = 'Check APK and AppImage on the device, reject other bytes and clear previous results'

export default async function ({ page, folder }) {
  const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
  const builds = process.env.NYX_SCREEN_TEST_BUILDS
  const manifest = join(folder, 'test-release')
  const assets = ['nyx-android.apk', 'nyx-desktop-' + version + '-linux-amd64.AppImage'].map((name, index) => {
    const path = builds ? resolve(builds, index === 0 ? 'nyx-android-' + version + '-test-key.apk' : name) : join(folder, name)
    if (!builds) writeFileSync(path, 'local fixture ' + index, { flag: 'wx' })
    const info = lstatSync(path)
    if (!info.isFile() || info.size === 0 || info.size > 256 * 1024 * 1024) throw new Error('Expected a local test build.')
    return { name, path, hash: createHash('sha256').update(readFileSync(path)).digest('hex') }
  })
  const bad = join(folder, 'damaged.apk')
  writeFileSync(bad, 'changed installer')
  const old = await page.run("localStorage.getItem('nyx.lang')")
  writeFileSync(manifest, ['v' + version, ...assets.map(a => a.hash + '  ' + a.name), ''].join('\n'), { flag: 'wx' })
  try {
    for (const [i, asset] of assets.entries()) {
      const mobile = i === 0
      await page.size(mobile ? 'phone' : 'desktop')
      await page.run("localStorage.setItem('nyx.lang','" + (mobile ? 'zh' : 'en') + "')")
      await page.send('Network.setUserAgentOverride', { userAgent: mobile ? 'Android' : 'Linux' })
      await page.open('/download')
      if (await page.run("document.querySelector('[data-checksum] a').textContent") !== asset.name) throw new Error('Wrong platform')
      const { root } = await page.send('DOM.getDocument')
      const { nodeId } = await page.send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-checksum] input' })
      const select = async (file, words) => {
        await page.send('DOM.setFileInputFiles', { nodeId, files: [file] })
        await page.sees(words)
        if (await page.run("document.querySelector('[data-checksum] input').files.length")) throw new Error('The file is still selected')
      }
      const requests = await page.run("performance.getEntriesByType('resource').length")
      await select(asset.path, mobile ? '与发布清单中的校验值一致。' : 'Matches the release checksum.')
      await page.shot('99-verified')
      await select(bad, mobile ? '校验值不一致，请勿安装这个文件。' : 'Checksum mismatch. Do not install this file.')
      if (await page.run("performance.getEntriesByType('resource').length") !== requests) throw new Error('Unexpected network traffic')
      await page.shot('99-damaged')
    }
  } finally {
    unlinkSync(manifest)
    await page.send('Network.setUserAgentOverride', { userAgent: '' })
    await page.run(old === null ? "localStorage.removeItem('nyx.lang')" : "localStorage.setItem('nyx.lang'," + JSON.stringify(old) + ")")
  }
}

import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const title = 'The owner hears once which tools an update took away, and gets words for a skill in their place'

export default async function ({ page, api, folder, until }) {
  // As a version from before left it.
  const db = new DatabaseSync(join(folder, 'home/state/forge.sqlite'))
  db.exec(`CREATE TABLE forged_tools (name TEXT PRIMARY KEY, description TEXT NOT NULL, spec_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1);
    INSERT INTO forged_tools VALUES
      ('custom_disk_space', 'How full the disk is', '{"command":"df -h --output=target,size,used,avail,pcent /workspace | tail -n +2 | sort -k5 -r"}', 1),
      ('custom_morning_train', 'When the next train to work leaves', '{"method":"GET","url":"https://trains.example/next?from=home"}', 1)`)
  db.close()
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.open('/')
    await page.sees('Legacy tools disabled')
    await page.sees('Disk space, Morning train')
    await page.shot('04-stopped')
    await page.press('Legacy tools disabled')
    await page.sees('https://trains.example/next?from=home')
    await page.shot('04-what-they-did')
    await page.press('Cancel')
  }
  await page.run('localStorage.setItem("nyx.lang", "zh")')
  await page.open('/')
  try {
    await page.sees('旧版工具已停用')
  } finally {
    await page.run('localStorage.removeItem("nyx.lang")')
  }
  await page.open('/')
  await page.press('Legacy tools disabled')
  await page.press('Create a skill')
  const words = await until('The proposed skill in the main composer', () => page.run('location.pathname + location.search === "/" && document.querySelector(".composer textarea")?.value'))
  if (!words.startsWith('Write a skill for each of these') || !words.includes('- Disk space: How full the disk is\n  df -h')) throw new Error(`The message says: ${words}`)
  await page.open('/')
  await page.sees('Nyx')
  if ((await api('/api/setup/notice')).notice?.kind === 'stopped-tools') throw new Error('It is told again.')
}

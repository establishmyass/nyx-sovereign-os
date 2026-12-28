import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const title = 'The owner connects a device with the server, and only its yes makes a backup there'

export default async function ({ page, api, answer, until, folder }) {
  // The real program from the server, with a stand-in for systemd.
  const care = join(folder, 'care')
  const bin = join(care, 'bin')
  for (const name of [join(care, 'door'), bin, join(folder, 'code/deploy/vps/backups')]) mkdirSync(name, { recursive: true })
  const program = (path, body) => { writeFileSync(path, `#!/bin/bash\n${body}\n`); chmodSync(path, 0o755) }
  program(join(folder, 'code/deploy/vps/sovereignctl'), 'echo "Backup created: sovereign-backup.tar.gz"')
  program(join(bin, 'systemd-run'), 'while [ "$1" != -- ]; do shift; done; shift; setsid "$@" >/dev/null 2>&1 </dev/null &')
  program(join(bin, 'systemctl'), 'echo active')
  program(join(bin, 'docker'), 'if [ "$1" = ps ]; then printf "sovereign-agent\\tnyx\\trunning\\tUp\\n"; fi')
  program(join(bin, 'apt-get'), 'test "$1" = -s')
  writeFileSync(join(care, 'config.json'), JSON.stringify({ dir: join(folder, 'code'), uid: process.getuid(), container: null }))
  const helper = ['-I', join(import.meta.dirname, '../../../deploy/vps/server-care/helper.py'), '--try', care, join(folder, 'care.log'), `${bin}:/usr/bin:/bin`]
  const server = spawn('python3', [...helper, 'serve'], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise(ready => server.stdout.once('data', ready))
  answer(/back yourself up/, { toolCalls: [{ name: 'server_change', arguments: { action: 'backup' } }] }, { content: 'The backup is made.' })
  try {
    await page.size('phone')
    const id = await page.openArchive('backup')
    await page.write('Please back yourself up on the server')
    await page.sees('Make a backup of Nyx on the server')
    await page.shot('95-question')
    await page.press('Approve')
    await page.sees('isn\'t connected with your server yet')

    await page.open('/settings?page=server')
    await page.press('Connect this device')
    await page.shot('96-code')
    await page.fill('Code from the server', 'ABCD-EFGH-JKLM-NPQR')
    await page.press('Connect')
    await page.sees('no code to connect with')
    // The browser also notes a refusal that was meant to happen.
    page.problems.length = 0
    await page.fill('Code from the server', execFileSync('python3', [...helper, 'code'], { encoding: 'utf8' }).trim().toLowerCase())
    await page.press('Connect')
    await page.sees('Authorized for approvals')
    await page.shot('97-connected')

    await page.open('/activity')
    await page.sees('Make a backup of Nyx on the server')
    await page.press('Approve')
    await page.sees('You said yes.')
    await page.size('desktop')
    await page.open('/settings?page=server')
    await page.sees('Authorized for approvals')
    await page.press('Check server status')
    await page.sees('Available memory')
    await page.sees('sovereign-agent')
    await page.shot('97-connected')
    await until('The backup', async () => {
      const chats = (await api('/api/home')).chats
      const backup = chats.find(chat => chat.id === id)
      if (backup?.words.includes('The backup is made.')) return true
      throw new Error(`Backup status: ${backup?.isWaiting ? 'awaiting approval' : backup?.isBusy ? 'busy' : backup?.words ?? 'chat missing'}`)
    }, 20)
  } finally {
    server.kill()
  }
}

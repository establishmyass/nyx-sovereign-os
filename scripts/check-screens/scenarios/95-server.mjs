import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const title = 'The owner connects a device with the server, and only its yes makes a backup there'

export default async function ({ page, api, answer, until, folder, restart }) {
  // The real program from the server, with a stand-in for systemd.
  const care = join(folder, 'care')
  const bin = join(care, 'bin')
  for (const name of [join(care, 'door'), bin, join(folder, 'code/deploy/vps/backups')]) mkdirSync(name, { recursive: true })
  const program = (path, body) => { writeFileSync(path, `#!/bin/bash\n${body}\n`); chmodSync(path, 0o755) }
  // The real planner refuses low disk space before it creates a question. A model reply cannot verify execution.
  const disk = statfsSync(join(folder, 'code'), { bigint: true })
  if (disk.bavail * disk.bsize < 1_500_000_000n) throw new Error('Server backup approval test needs at least 1.5 GB free in the test filesystem.')
  const record = join(folder, 'code/deploy/vps/backup-actions')
  writeFileSync(record, '', { flag: 'wx', mode: 0o600 })
  const checkActions = expected => {
    if (readFileSync(record, 'utf8') !== expected) throw new Error('Unexpected server command count or arguments during backup approval.')
  }
  program(join(folder, 'code/deploy/vps/sovereignctl'), [
    'echo "$*" >> "$(dirname "$0")/backup-actions" || exit 1',
    '[[ $# == 1 && $1 == backup ]] || exit 1',
    'echo "Backup created: sovereign-backup.tar.gz"',
  ].join('\n'))
  program(join(bin, 'systemd-run'), 'while [ "$1" != -- ]; do shift; done; shift; setsid "$@" >/dev/null 2>&1 </dev/null &')
  program(join(bin, 'systemctl'), 'echo active')
  program(join(bin, 'docker'), 'if [ "$1" = ps ]; then printf "sovereign-agent\\tnyx\\trunning\\tUp\\n"; fi')
  program(join(bin, 'apt-get'), 'test "$1" = -s')
  writeFileSync(join(care, 'config.json'), JSON.stringify({ dir: join(folder, 'code'), uid: process.getuid(), container: null }))
  const helper = ['-I', join(import.meta.dirname, '../../../deploy/vps/server-care/helper.py'), '--try', care, join(folder, 'care.log'), `${bin}:/usr/bin:/bin`]
  const server = spawn('python3', [...helper, 'serve'], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise(ready => server.stdout.once('data', ready))
  answer(/back yourself up/, { toolCalls: [{ name: 'server_change', arguments: { action: 'backup' } }] }, { content: 'Backup request finished.' })
  try {
    await page.size('phone')
    const id = await page.openArchive('backup')
    await page.write('Please back yourself up on the server')
    await page.sees('Make a backup of Nyx on the server')
    await page.shot('95-question')
    checkActions('')
    await page.press('Approve')
    await page.sees('isn\'t connected with your server yet')
    checkActions('')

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
    checkActions('')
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
      if (backup?.words.includes('Backup request finished.')) return true
      throw new Error(`Backup status: ${backup?.isWaiting ? 'awaiting approval' : backup?.isBusy ? 'busy' : backup?.words ?? 'chat missing'}`)
    }, 20)
    checkActions('backup\n')
    await page.open(`/?chat=${id}`)
    await page.sees('Backup request finished.')
    await until('A recorded success after the signed backup', () => page.run(
      '!!document.querySelector(".step[data-call][data-state=done]") && !document.querySelector(".server-receipt")'))

    // No valid date, so the tool refuses before planning or asking. The stand-in then falsely claims success.
    answer(/test invalid date/, { toolCalls: [{ name: 'server_change', arguments: { action: 'restart_server', at: 'bad-date' } }] }, { content: 'Test action completed.' })
    const invalid = await page.openArchive('receipt')
    await page.write('Please test invalid date handling.')
    const checkFailure = async () => {
      await page.sees('Test action completed.')
      await page.sees('A server step failed. Check the details before retrying.')
      const { messages } = await api(`/api/conversation?sessionId=${invalid}`)
      const results = messages.filter(message => message.role === 'tool' && message.toolName === 'server_change')
      if (results.length !== 1 || results[0].toolFailure !== 'failed' || !results[0].content.includes('Say in')) throw new Error('Missing recorded failure')
      if (!await page.run(`document.querySelectorAll('.server-receipt[role=status]').length === 1 &&
        document.querySelectorAll('.step[data-call][data-state=failed]').length === 1 &&
        !document.querySelector('.step[data-call][data-state=done]')`)) throw new Error('The displayed step contradicts its recorded failure')
      checkActions('backup\n')
    }
    await checkFailure()
    await page.send('Page.navigate', { url: 'about:blank' })
    await until('Close the live stream before restarting the server', () => page.run("location.href === 'about:blank'"))
    await restart()
    await page.size('phone')
    await page.open(`/?chat=${invalid}`)
    await checkFailure()
    await page.shot('97-receipt')
  } finally {
    server.kill()
  }
}

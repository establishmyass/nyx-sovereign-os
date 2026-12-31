#!/usr/bin/env node
/** Non-graphical Linux worker. One short-lived connection, no listening port or persistent pairing key. */
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { pair } from '../src/computer/computer.js'
import { openLink } from '../src/computer/link.js'
import { grantProject, projectOf } from '../src/computer/developer.js'

const zh = (process.env.LC_ALL || process.env.LANG || '').startsWith('zh')
const say = (chinese, english) => zh ? chinese : english
const [host, path, minutes = '30'] = process.argv.slice(2)
if (!host || !path || !Number.isInteger(+minutes) || +minutes < 1 || +minutes > 60) {
  throw Error('node apps/desktop/scripts/developer.mjs https://nyx.example /path/to/nyx [1-60]')
}
const server = new URL(host)
if (host.replace(/\/$/,'') !== server.origin || server.protocol !== 'https:') throw Error('Use the HTTPS origin of your Nyx Server.')
const project = projectOf(path)
console.log(server.origin, JSON.stringify(project.name), project.base)
console.log(say(
  '仅连接你信任的 Nyx 服务器。允许本机 Codex 使用订阅额度跨模块修改项目副本。补丁和 Android 测试 APK 在服务器保留 24 小时。独立推进最多调用两次 Codex，一起工作调用一次。按 Ctrl+C 可立即撤销。',
  'Connect only to your trusted Nyx server. Allows cross-module edits on a copy of this commit using your Codex subscription. Patches and Android test APKs stay on the server for 24 hours. Independent work uses up to two Codex calls, collaboration uses one. Press Ctrl+C to revoke.'))
const rl = createInterface({input:process.stdin,output:process.stdout})
const digits = await rl.question(say('电脑配对码（六位） ', 'Computer pairing code (six digits) '))
rl.close()
const identity = await pair(server.origin, digits, 'worker-'+randomUUID())
const grant = grantProject(project,+minutes)
const timer = setTimeout(stop, Math.max(0,grant.until-Date.now()))
function stop() {
  grant.revoke()
  clearTimeout(timer)
  link.close()
}
const link = openLink({
  server: server.origin, ...identity,
  missing: async () => say('仅允许项目任务','Project tasks only'),
  lost() {},
  onState(state) {
    console.log(state, new Date(grant.until).toISOString())
    if (state === 'removed') stop()
  },
  async answer(q) {
    if (q.do !== 'developer') throw Error('Project builds only')
    return {ok: await grant.answer(q.request)}
  },
})
process.once('SIGINT',stop)
process.once('SIGTERM',stop)

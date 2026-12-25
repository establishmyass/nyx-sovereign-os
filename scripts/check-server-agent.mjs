/**
 * Runs inside the app's container, started by check-server.mjs. It hands a project to a coding agent the way she does,
 * through the real door and as a user of its own. In the agent's place stands a program that does what its task says.
 */

import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'

const from = name => import(`/app/packages/${name}/dist/index.js`)
const [{ AbilityRegistry, CredentialsVault, NyxKernel, SettingsStore, ToolRegistry }, { DoorWorkspace }, { NyxCodingService }, { openAcp }] = await Promise.all(['kernel', 'workspace', 'coding', 'adapters'].map(from))

const home = mkdtempSync('/tmp/nyx-agent-')
const workspace = new DoorWorkspace({ root: process.env.NYX_WORKSPACE, door: process.env.NYX_WORKSPACE_DOOR })
await workspace.look()
const kernel = new NyxKernel()
const settings = new SettingsStore(join(home, 'settings.json'))
const vault = new CredentialsVault({ homeDir: home, env: {} })
vault.setSecret('CODING_STANDIN_KEY', 'key-of-the-agent')
const abilities = new AbilityRegistry(settings, kernel)
const asked = []
for (const [name, service] of Object.entries({ settings, vault, abilities, tools: new ToolRegistry(kernel), sentinel: { hasYes: () => true }, router: { isUsedUp: () => false, noteCost: () => true } })) kernel.provide(name, service)
kernel.intercept('tools:pre-execute', async (request, next) => { asked.push(request.args.command); return request.args.command === 'git push' ? { allow: false, reason: 'No', args: request.args } : next(request) })
const coding = await kernel.mount(new NyxCodingService({ workspace }))
abilities.slot('coding-agents').fill({
  id: 'standin', name: 'Standin', company: 'Standin', key: { name: 'CODING_STANDIN_KEY', label: 'Standin' },
  open: place => openAcp({ command: 'node', args: ['--input-type=module', '-e', process.env.STANDIN_PROGRAM], env: { KEY: place.key } }, place),
})

const work = async (acts, id) => {
  const task = `DO:${JSON.stringify(acts)}`
  coding.whyAsk('', 'site')
  const job = id === undefined ? coding.begin({ agent: '', project: 'site', task, minutes: 3 }, { sessionId: 'check' }) : coding.goOn({ id, task, sessionId: 'check', minutes: 3 })
  return coding.wait(job.id, 180_000, 'check')
}
const look = 'echo "user $(id -u) in $(id -G)"; for place in /workspace /var/lib/nyx-workspace/home /run/nyx-door /run/nyx/worker $(dirname $HOME)/*/; do [ "$place" = "$HOME/" ] || { ls $place >/dev/null 2>&1 && echo OPEN $place; }; done; ls -A; git log --format=%s; curl -sS -m 5 http://169.254.169.254 >/dev/null 2>&1 && echo OPEN; true'
const first = await work([{ run: look }, { env: 1 }, { ask: { kind: 'execute', title: 'Push', rawInput: { command: 'git push' } } }, { write: ['index.js', 'two\n'] }, { write: ['.env', 'KEY=2'] }])
const second = await work([{ read: 'index.js' }, { write: ['more.js', 'more\n'] }], first.id)
await coding.signOut('standin')
const { ok, stdout } = await workspace.run('bash_exec', { command: `git show ${second.branch}:index.js; git show ${second.branch}:more.js; git status --porcelain; cat .env; git log -1 --format=%an ${second.branch}; ls -A ../.nyx-parcels`, cwd: 'site' })
console.log(JSON.stringify({ first, second, asked, ok, stdout }))
await kernel.shutdown()
process.exit(0)

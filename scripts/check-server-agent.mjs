/**
 * Runs inside the app's container, started by check-server.mjs. It hands a project to a coding agent the way she does,
 * through the real door and as a user of its own. In the agent's place stands a program that does what its task says.
 */

import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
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
const charged = []
// Only the synthetic 'check' session is known to have no shared spending cap.
// Unknown sessions still fail the paid-agent check, and each receipt is metered.
const router = {
  isUsedUp: () => false,
  hasHardLimit: sessionId => sessionId === 'check' ? false : undefined,
  noteCost: ({ costUsd }) => { charged.push(costUsd); return true },
}
for (const [name, service] of Object.entries({ settings, vault, abilities, tools: new ToolRegistry(kernel), sentinel: { hasYes: () => true }, router })) kernel.provide(name, service)
kernel.intercept('tools:pre-execute', async (request, next) => { asked.push(request.args.command); return request.args.command === 'git push' ? { allow: false, reason: 'No', args: request.args } : next(request) })
// Stands for the provider of the key. Only the app gets here, so what the agent asks has to come through the door for keys.
const keys = []
const provider = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (req.method !== 'POST' || req.url !== '/v1/messages' || body.model !== 'claude-sonnet-5-6'
    || body.max_tokens !== 64 || body.service_tier !== 'standard_only' || !body.messages?.length) {
    res.writeHead(400).end()
    return
  }
  keys.push(req.headers['x-api-key'])
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({
    type: 'message', model: body.model, content: [{ type: 'text', text: 'the provider answers' }],
    usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }))
})
await new Promise(done => provider.listen(0, '127.0.0.1', done))
const coding = await kernel.mount(new NyxCodingService({ workspace }))
abilities.slot('coding-agents').fill({
  id: 'standin', name: 'Standin', company: 'Standin', key: { name: 'CODING_STANDIN_KEY', label: 'Standin' }, provider: { origin: `http://127.0.0.1:${provider.address().port}`, allows: (method, path) => method === 'POST' && path === '/v1/messages', header: 'x-api-key' },
  open: place => openAcp({ command: 'node', args: ['--input-type=module', '-e', process.env.STANDIN_PROGRAM], env: { KEY: place.key, BASE: place.keyAddress } }, place),
})

const work = async (acts, id) => {
  const task = `DO:${JSON.stringify(acts)}`
  coding.whyAsk('', 'site')
  const job = id === undefined ? coding.begin({ agent: '', project: 'site', task, minutes: 3 }, { sessionId: 'check' }) : coding.goOn({ id, task, sessionId: 'check', minutes: 3 })
  return coding.wait(job.id, 180_000, 'check')
}
const look = 'echo "user $(id -u) in $(id -G)"; for place in /workspace /var/lib/nyx-workspace/home /run/nyx-door /run/nyx/worker $(dirname $HOME)/*/; do [ "$place" = "$HOME/" ] || { ls $place >/dev/null 2>&1 && echo OPEN $place; }; done; ls -A; git log --format=%s; curl -sS -m 5 http://169.254.169.254 >/dev/null 2>&1 && echo OPEN; true'
const first = await work([{ run: look }, { env: 1 }, { think: '/v1/messages' }, { ask: { kind: 'execute', title: 'Push', rawInput: { command: 'git push' } } }, { write: ['index.js', 'two\n'] }, { write: ['.env', 'KEY=2'] }])
const second = await work([{ read: 'index.js' }, { write: ['more.js', 'more\n'] }], first.id)
await coding.signOut('standin')
const { ok, stdout } = await workspace.run('bash_exec', { command: `git show ${second.branch}:index.js; git show ${second.branch}:more.js; git status --porcelain; cat .env; git log -1 --format=%an ${second.branch}; ls -A ../.nyx-parcels`, cwd: 'site' })
console.log(JSON.stringify({ first, second, asked, ok, stdout, keys, charged }))
await kernel.shutdown()
process.exit(0)

/**
 * Has Nyx look after the server that `check.mjs` set her up on: turned on over SSH, connected with the code, asked in
 * the chat, and with a yes that is signed the way the app signs it. It updates and restarts that server for real.
 */

const words = new TextEncoder()
const base64 = bytes => Buffer.from(bytes).toString('base64')
/** What another program in one of the containers could send. */
const KNOCK = 'const s=require("net").connect("/run/nyx-server-care/care.sock");let t="";s.on("connect",()=>s.write(process.argv[1]+"\\n"));s.on("data",d=>t+=d);s.on("error",e=>console.log(e.code));s.on("close",()=>console.log(t))'

/** The next step that the stand-in for the model takes, and what it says afterwards. */
let step
export const replyWithStep = (request) => {
  if (request.messages.at(-1)?.role === 'tool' || step === undefined) return undefined
  const call = step
  step = undefined
  return { toolCalls: [call] }
}

export async function checkServerCare({ run, talk, call, until, check, restartServer, isLong, appImage }) {
  const knock = (request, container = 'sovereign-agent') => run(`engine exec ${container} node -e '${KNOCK}' '${JSON.stringify(request)}'`).trim()
  const conversation = async () => (await call('/api/conversation?sessionId=care')).data
  const isBack = () => until('Her return', async () => (await call('/api/nyx')).status === 200, 120)

  check(run('nyx server-care').includes('Server care is off') && (await call('/api/server-care')).data.state === 'off', 'server care is off until the owner turns it on')
  check(knock({ do: 'status' }) === 'ENOENT', 'and there is no way from her to the server')
  const shown = await talk('nyx server-care on', [['Turn it on? [Y/n]', '']], 240)
  const code = /^ +([A-Z2-9]{4}(?:-[A-Z2-9]{4}){3})$/m.exec(shown)?.[1]?.replaceAll('-', '') ?? ''
  check(code.length === 16, 'turning it on says what it means, and shows a code')
  await isBack()

  // ── A device, as in the app ──
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  const key = base64(await crypto.subtle.exportKey('spki', pair.publicKey))
  const prove = async (secret) => {
    const hmac = await crypto.subtle.importKey('raw', words.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    return call('/api/server-care/device', { name: 'Check phone', key, proof: base64(await crypto.subtle.sign('HMAC', hmac, words.encode(`nyx-server-care device v1\nCheck phone\n${key}`))) })
  }
  check((await prove('ABCDEFGHJKLMNPQR')).status === 400, 'a wrong code connects nothing')
  const { data: { device } } = await prove(code)
  check(typeof device === 'string' && (await prove(code)).status === 400, 'the code connects one device, once')
  const sign = async (detail) => {
    const at = Math.floor(Date.now() / 1000)
    return JSON.stringify({ device, at, signature: base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, words.encode(`nyx-server-care yes v1\n${at}\n${detail}`))) })
  }

  /** Ask her in the chat, answer her question if she has one, and give back what the step brought. */
  const ask = async (text, name, args, { onQuestion, seconds = 120 } = {}) => {
    const before = (await conversation()).messages?.at(-1)?.id ?? 0
    step = { name, arguments: args }
    await call('/api/messages', { text, sessionId: 'care' })
    let detail = ''
    return until(`The end of "${text}"`, async () => {
      const { pending } = (await call('/api/approvals')).data
      if (pending?.[0] !== undefined && detail === '') {
        const [question] = pending
        await onQuestion?.(question)
        detail = question.detail
        await call('/api/approvals/decide', { code: question.code, decision: 'approve', proof: await sign(detail) })
      }
      const { messages, openRuns } = await conversation()
      const result = messages?.findLast(message => message.role === 'tool' && message.id > before)?.content
      return openRuns?.length === 0 && result !== undefined && { result, detail }
    }, seconds)
  }

  // ── Looking ──
  const overview = await ask('How is the server?', 'server_look', { what: 'overview' })
  check(/"system":"(?:Debian|Ubuntu)/.test(overview.result) && overview.result.includes('sovereign-agent') && overview.detail === '', 'she sees how the server is, without a question', overview.result)
  for (const what of ['updates', 'disk', 'services', 'containers', 'firewall', 'sign_ins']) {
    const { result } = await ask(`Look at ${what}`, 'server_look', { what })
    check(result.includes(`"what":"${what}"`), `she sees ${what}`, result)
    if (what === 'sign_ins') check(result.includes('"with":"publickey"') && result.includes('10.77.0.1'), 'with the sign-ins of this check', result)
    if (what === 'firewall') check(result.includes('"isGuarded":true'), 'and that the firewall is on', result)
  }

  // ── A change ──
  run(`printf '[Unit]\\nDescription=A shop\\n[Service]\\nExecStart=/bin/sleep infinity\\n[Install]\\nWantedBy=multi-user.target\\n' > /etc/systemd/system/shop.service; systemctl daemon-reload; systemctl enable -q --now shop`)
  const startedAs = () => run('systemctl show -p InvocationID --value shop').trim()
  const first = startedAs()
  const restarted = await ask('Restart the shop', 'server_change', { action: 'restart_service', name: 'shop' }, {
    onQuestion: async ({ code: question, detail }) => {
      const refused = await call('/api/approvals/decide', { code: question, decision: 'approve' })
      check(refused.data.decided === false && startedAs() === first, 'a yes without the signature of the device does nothing', refused.text)
      check(detail.startsWith('Restart the service shop.service'), 'she shows what will happen')
    },
  })
  check(restarted.result.includes('It runs again') && startedAs() !== first, 'after the owner\'s yes she restarts the service', restarted.result)
  const refused = await ask('Restart SSH', 'server_change', { action: 'restart_service', name: 'ssh' })
  check(refused.result.includes('may not touch it') && refused.detail === '', 'she can\'t touch SSH, and doesn\'t even ask', refused.result)

  // ── Others at the door ──
  const plan = JSON.parse(knock({ do: 'plan', action: 'backup' }))
  check(JSON.parse(knock({ do: 'start', plan: plan.id })).ok === false && JSON.parse(knock({ do: 'start', plan: plan.id, device, at: Math.floor(Date.now() / 1000), signature: base64(new Uint8Array(64)) })).ok === false, 'a program in her container can\'t say yes')
  run(`engine run -d --name stranger --user 10001:10001 -v /var/lib/nyx-server-care/door:/run/nyx-server-care:ro ${appImage} sleep 300`)
  check(!knock({ do: 'status' }, 'stranger').includes('"ok"'), 'another container gets no answer, even with the door in it')
  run('engine rm -f stranger')

  // ── The usual care ──
  const cleaned = await ask('Clean up', 'server_change', { action: 'clean_disk' }, { seconds: 300 })
  check(cleaned.result.includes('"state":"done"'), 'she cleans up the disk', cleaned.result)
  const updates = await ask('Install the updates', 'server_change', { action: 'install_updates' }, { seconds: 900 })
  check(updates.result.includes('"state":"done"') || updates.result.includes('Everything is up to date'), 'she installs updates, or says that there are none', updates.result)
  if (isLong) {
    run(`git clone -q --bare /opt/nyx /srv/newer.git && git --git-dir=/srv/newer.git update-ref refs/heads/main HEAD && git -C /opt/nyx remote set-url origin /srv/newer.git
      git clone -q -b main /srv/newer.git /srv/newer && cd /srv/newer && echo "Something new" > packages/web/app/nyx-update-test.txt && git add packages/web/app/nyx-update-test.txt && git -c user.name=check -c user.email=check@example.com commit -qm "Bring something new" && git push -q origin main`)
    const rules = run('ufw show added')
    const updated = await ask('Update yourself', 'server_change', { action: 'update_nyx' }, { seconds: 1200 })
    check(updated.detail.includes('- Bring something new'), 'she shows what an update of herself brings', updated.detail)
    // She is back a moment before the update ends, since it checks last that she runs.
    const result = await until('The end of the update', async () => {
      const { result: now } = await ask('How did it end?', 'server_look', { what: 'changes' })
      return !now.includes('"what":"Update Nyx","state":"running"') && now
    }, 300)
    check(/"what":"Update Nyx","state":"done"/.test(result) && run('engine exec sovereign-agent cat /app/packages/web/app/nyx-update-test.txt').includes('Something new'), 'she updates herself, comes back, and knows how it ended', result)
    check(run('ufw show added') === rules && run('ls /opt/nyx/deploy/vps/backups').includes('.tar.gz.age') && run('stat -c %u:%a /root/.config/nyx/server.agekey').trim() === '0:600', 'with a backup first, and without touching the firewall')
  }

  // ── A restart ──
  const down = await ask('Restart the server', 'server_change', { action: 'restart_server', at: 'now' })
  check(down.detail.startsWith('Restart the server now'), 'she restarts the server')
  await restartServer()
  await isBack()
  // The part of it that runs on the server may start a moment after she does.
  const status = await until('Server care after the restart', async () => { const { data } = await call('/api/server-care'); return data.state === 'on' && data }, 90)
  check(status.devices.length === 1, 'afterwards server care is there again, with the device', status)

  // ── The log, and the end ──
  const log = run('nyx server-care log')
  for (const line of ['turned server care on', 'Connected the device "Check phone"', 'Yes from "Check phone": Restart the service shop.service', 'Done: Restart the service shop.service', 'Refused a program that isn\'t Nyx', 'Restarting the server', 'Looked at']) check(log.includes(line), `the log says: ${line}`, log)
  check(run('nyx server-care off').includes('Server care is off'), 'one command turns it off')
  await isBack()
  check((await call('/api/server-care')).data.state === 'off' && knock({ do: 'status' }) === 'ENOENT', 'and she is locked in again')
  check(run('ls -d /var/lib/nyx-server-care /etc/systemd/system/nyx-server-care.service 2>/dev/null || true').trim() === '' && run('systemctl list-units --all --plain --no-legend "nyx-care*" "nyx-server-care*"').trim() === '', 'nothing of it is left but the log')
}

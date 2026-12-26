#!/usr/bin/env node
/**
 * Standalone Nyx OS v4.1 CLI binary (`nyx up|setup|ask|pair|doctor|vault|backup|restore|version`).
 * @module @nyx-os/cli/bin
 */

import { NyxAuthService, qrText } from '@nyx-os/auth'
import { CredentialsVault, NyxKernel, SettingsStore, publicAddress, readWayOut, withReasons } from '@nyx-os/kernel'
import { NyxMemoryService } from '@nyx-os/memory'
import type { ModelRoleId } from '@nyx-os/router'
import type { WorkspaceAddress } from '@nyx-os/workspace'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import {
  NYX_OS_VERSION,
  createNyxOs,
  describeClosedChannels,
  exportSovereignBackup,
  importSovereignBackup,
} from './index.ts'
import { memoryPlaces } from './her-memory.ts'
import { SetupStopped, runSetup } from './setup.ts'
import { answerApprovalsInTerminal } from './terminal-approvals.ts'
import { watchWayOut } from './way-out-watch.ts'

function readFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

function resolveHome(argv: readonly string[]): string {
  return readFlag(argv, '--home') ?? process.env.NYX_HOME ?? process.env.SOVEREIGN_HOME ?? join(homedir(), '.nyx-os')
}

/** Where a browser reaches this server. */
function publicUrl(homeDir: string, host: string, port: number): string {
  const settings = new SettingsStore(join(homeDir, 'settings.json'))
  return publicAddress(settings, process.env.NYX_PUBLIC_URL) ?? `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`
}

/** The owner's way back in. It works on the server itself, also while Nyx is running. */
async function runAuthCommand(argv: readonly string[]): Promise<void> {
  const homeDir = resolveHome(argv)
  const kernel = new NyxKernel()
  kernel.provide('vault', new CredentialsVault({ homeDir }))
  const auth = await kernel.mount(new NyxAuthService({ dbPath: join(homeDir, 'state', 'auth.sqlite') }))
  const url = publicUrl(homeDir, process.env.NYX_HOST ?? '127.0.0.1', Number(process.env.NYX_PORT ?? process.env.SOVEREIGN_PORT ?? '3080'))
  const printSetupLink = (): void => {
    console.log(`Open this link within an hour to set your password and authenticator app:\n${url}/setup#token=${auth.createSetupKey()}`)
  }
  try {
    switch (argv[1] ?? 'status') {
      case 'status':
        console.log(auth.isSetUp
          ? `Set up. ${auth.listDevices().length} device(s) signed in, ${auth.recoveryCodesLeft()} recovery code(s) left.`
          : 'Not set up yet. Run "nyx auth setup-link".')
        return
      case 'setup-link':
        printSetupLink()
        return
      case 'devices':
        for (const device of auth.listDevices()) {
          console.log(`${device.id}  ${device.name}  last used ${new Date(device.lastSeenAt).toISOString()} from ${device.lastIp || 'the server'}`)
        }
        return
      case 'add-device':
        console.log(`Key (shown once, use it as "Authorization: Bearer <key>"): ${auth.addDevice({ name: argv[2] ?? 'Command line' }).key}`)
        return
      case 'remove-device': {
        const id = argv[2] ?? ''
        if (id === '--all') console.log(`Removed ${auth.removeOtherDevices(undefined)} device(s).`)
        else if (auth.removeDevice(id)) console.log('Removed.')
        else {
          console.error('No device has that id. "nyx auth devices" lists them.')
          process.exitCode = 1
        }
        return
      }
      case 'reset':
        if (!argv.includes('--yes')) {
          console.error('This removes your password, authenticator app, recovery codes and every signed-in device. Nyx keeps her memory and files.\nRun "nyx auth reset --yes" to go on.')
          process.exitCode = 1
          return
        }
        auth.reset()
        printSetupLink()
        return
      default:
        console.error('Usage: nyx auth status | setup-link | devices | add-device <name> | remove-device <id>|--all | reset --yes')
        process.exitCode = 1
    }
  } finally {
    await kernel.shutdown()
  }
}

/** Her memory as files: where it is, and making the index anew from what stands in them. It works while she runs, too. */
async function runMemoryCommand(argv: readonly string[]): Promise<void> {
  const sub = argv[1]?.startsWith('--') === false ? argv[1] : 'status'
  if (sub !== 'status' && sub !== 'rebuild') {
    console.error('Usage: nyx memory status | rebuild')
    process.exitCode = 1
    return
  }
  const kernel = new NyxKernel()
  const memory = await kernel.mount(new NyxMemoryService(memoryPlaces(resolveHome(argv))))
  try {
    if (sub === 'rebuild') console.log(`Read ${memory.rebuild()} things from the files, and made the index from them.`)
    await memory.settled()
    const { folder, problems, hasHistory, why } = memory.about()
    console.log(`Her memory is in ${folder}: ${memory.items().length} files.\n${hasHistory ? 'Git keeps its history there.' : `There is no history of it. ${why}`}`)
    for (const problem of problems) console.log(`  ${problem.path ?? problem.line ?? problem.id ?? ''}: ${problem.why}`)
  } finally {
    await kernel.shutdown()
  }
}

/** Where her files are, as the server's setup says it. */
function workspaceFromEnv(): WorkspaceAddress | undefined {
  const { NYX_WORKSPACE: root, NYX_WORKSPACE_DOOR: door } = process.env
  return root === undefined ? undefined : { root, ...(door ? { door } : {}) }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const cmd = argv[0] ?? 'up'
  const router = readWayOut()
  if (router !== undefined) globalThis.fetch = withReasons(globalThis.fetch, router)

  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    console.log(`Nyx OS v${NYX_OS_VERSION}`)
    return
  }

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log([
      `Nyx OS v${NYX_OS_VERSION} — Sovereign Personal AI Agent OS`,
      '',
      'Usage:',
      '  nyx up [--host 127.0.0.1] [--port 3080]       Start her: the app and the chat apps',
      '  nyx setup                                     Pick what she can use: AI model, web search, Telegram, mail, address',
      '  nyx ask [--role R] [--route M] [--yes] "<prompt>"  Run one turn and print the reply.',
      '                                                Asks here before a risky step. --yes approves them all',
      '  nyx pair <vps-url> <6-digit-code>             Pair this PC with a Nyx OS VPS (saves 0600 cache)',
      '  nyx doctor                                    Check Node, vault keys, Crowns, channels & weapons',
      '  nyx address                                   Print where a browser reaches her',
      '  nyx auth status | setup-link | devices | remove-device <id> | reset --yes',
      '                                                Your sign-in, and the way back in if you lose your phone',
      '  nyx vault list | set <KEY> <VALUE> | delete <KEY>',
      '  nyx memory status | rebuild                   Where her memory stands as files, and reading all of them anew',
      '  nyx backup [--out <file.nyxbak>] [--passphrase <pw>]',
      '  nyx restore <file.nyxbak> [--passphrase <pw>]',
      '  nyx version                                   Print Nyx OS version',
      '',
      'With --home <folder> a command works with the Nyx whose memory and keys are in that folder, and not with ~/.nyx-os.',
    ].join('\n'))
    return
  }

  if (cmd === 'pair') {
    const vpsUrl = (argv[1] ?? '').replace(/\/+$/, '')
    const code = (argv[2] ?? '').trim()
    if (!vpsUrl || !/^\d{6}$/.test(code)) {
      console.error('Usage: nyx pair <vps-url> <6-digit-code> [--node-id id] [--name name]')
      process.exit(1)
    }
    const homeDir = resolveHome(argv)
    const nodeId = readFlag(argv, '--node-id') ?? process.env.PC_NODE_ID ?? 'home-pc'
    const name = readFlag(argv, '--name') ?? process.env.PC_NODE_NAME ?? hostname()
    const platform = process.platform === 'darwin' ? 'macos' : (process.platform === 'win32' ? 'windows' : 'linux')
    const res = await fetch(`${vpsUrl}/nyx/mesh/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, nodeId, name, platform }),
      signal: AbortSignal.timeout(15_000),
    })
    const data = await res.json().catch(() => ({})) as {
      ok?: boolean
      nodeId?: string
      meshSecret?: string
      heartbeatPath?: string
      error?: string
    }
    if (!res.ok || data.ok !== true || !data.meshSecret) {
      console.error(`Pairing failed (HTTP ${res.status}): ${data.error ?? 'unknown_error'}`)
      process.exit(1)
    }
    mkdirSync(homeDir, { recursive: true })
    const cachePath = join(homeDir, 'pc-pair.json')
    writeFileSync(cachePath, JSON.stringify({
      vpsUrl,
      nodeId: data.nodeId ?? nodeId,
      name,
      platform,
      meshSecret: data.meshSecret,
      heartbeatPath: data.heartbeatPath ?? '/nyx/mesh/heartbeat',
      pairedAt: Date.now(),
    }, null, 2), { mode: 0o600 })
    try { chmodSync(cachePath, 0o600) } catch {}
    console.log(`Paired node "${data.nodeId ?? nodeId}" with ${vpsUrl}. Credentials cached at ${cachePath} (0600).`)
    console.log('Now start: node deploy/vps/pc-agent/sovereign-pc-bridge.mjs')
    return
  }

  if (cmd === 'auth') {
    await runAuthCommand(argv)
    return
  }

  if (cmd === 'memory') {
    await runMemoryCommand(argv)
    return
  }

  if (cmd === 'address') {
    console.log(publicUrl(resolveHome(argv), process.env.NYX_HOST ?? '127.0.0.1', Number(process.env.NYX_PORT ?? process.env.SOVEREIGN_PORT ?? '3080')))
    return
  }

  if (cmd === 'setup') {
    try {
      await runSetup({ homeDir: resolveHome(argv) })
      if (!argv.includes('--no-hint')) console.log('Start her again, if she is running, and she uses them.')
    } catch (error) {
      if (!(error instanceof SetupStopped)) throw error
      console.error(`\n${error.message}`)
      process.exitCode = 130
    }
    return
  }

  // For the setup on a server: the link as a picture, so that a phone can go on from there.
  if (cmd === 'qr') {
    process.stdin.setEncoding('utf8')
    let words = ''
    for await (const part of process.stdin) words += String(part)
    if (words.trim() !== '') console.log(qrText(words.trim()))
    return
  }

  if (cmd === 'vault') {
    const homeDir = resolveHome(argv)
    const vault = new CredentialsVault({ homeDir })
    const sub = argv[1] ?? 'list'
    if (sub === 'list') {
      const keys = vault.listVaultKeys()
      console.log(keys.length === 0 ? '(vault empty)' : keys.join('\n'))
      return
    }
    if (sub === 'set') {
      const key = argv[2] ?? ''
      const value = argv[3] ?? ''
      if (!key || !value) {
        console.error('Usage: nyx vault set <KEY> <VALUE>')
        process.exit(1)
      }
      vault.setSecret(key, value)
      console.log(`Saved encrypted secret "${key}" into ${homeDir}/vault.enc.json.`)
      return
    }
    if (sub === 'delete') {
      const key = argv[2] ?? ''
      if (!key) {
        console.error('Usage: nyx vault delete <KEY>')
        process.exit(1)
      }
      const deleted = vault.deleteSecret(key)
      console.log(deleted ? `Deleted "${key}" from vault.` : `Key "${key}" not found in vault.`)
      return
    }
    console.error(`Unknown vault subcommand "${sub}". Use list|set|delete.`)
    process.exit(1)
  }

  if (cmd === 'backup') {
    const homeDir = resolveHome(argv)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const outPath = readFlag(argv, '--out') ?? join(process.cwd(), `nyx-backup-${stamp}.nyxbak`)
    const passphrase = readFlag(argv, '--passphrase') ?? process.env.NYX_BACKUP_PASSPHRASE
    const res = await exportSovereignBackup({ homeDir, outPath, passphrase, workspace: workspaceFromEnv() })
    console.log(`Backup written: ${res.outPath} (${res.fileCount} files, ${res.bytes} bytes${res.leftOut === 0 ? '' : `, without ${res.leftOut} files that were too large or could not be read`})`)
    return
  }

  if (cmd === 'restore') {
    process.exitCode = 1
    const inPath = argv[1]
    if (!inPath) {
      console.error('Usage: nyx restore <file.nyxbak> [--passphrase <pw>] [--home <dir>]')
      process.exit(1)
    }
    const homeDir = resolveHome(argv)
    const passphrase = readFlag(argv, '--passphrase') ?? process.env.NYX_BACKUP_PASSPHRASE
    const res = await importSovereignBackup({ homeDir, inPath, passphrase }).catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)) })
    if (res === undefined) return
    console.log(`Restored ${res.restoredFiles} file(s) into ${res.homeDir}. Every device signs in again.${res.before === undefined ? '' : `\nWhat was there before is in ${res.before}. Take out what you still need, and delete it when everything is right.`}`)
    process.exitCode = 0
    return
  }

  if (cmd === 'doctor') {
    const os = await createNyxOs({
      homeDir: resolveHome(argv),
      enableTelegramPolling: false,
      enableDiscordGateway: false,
      enableFeishuWs: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
    })
    try {
      const checks: [string, boolean, string][] = [
        ['Node.js >= 24', Number(process.versions.node.split('.')[0]) >= 24, `v${process.versions.node}`],
        ['Anthropic', Boolean(os.vault.resolve('ANTHROPIC_API_KEY')), 'ANTHROPIC_API_KEY'],
        ['OpenAI', Boolean(os.vault.resolve('OPENAI_API_KEY')), 'OPENAI_API_KEY'],
        ['Google Gemini', Boolean(os.vault.resolve('GEMINI_API_KEY')), 'GEMINI_API_KEY'],
        ['xAI', Boolean(os.vault.resolve('XAI_API_KEY')), 'XAI_API_KEY'],
        ['DeepSeek API', Boolean(os.vault.resolve('DEEPSEEK_API_KEY')), 'DEEPSEEK_API_KEY'],
        ['Telegram Bridge', Boolean(os.vault.resolve('TELEGRAM_BOT_TOKEN') && os.vault.resolve('TELEGRAM_ALLOWED_USER_IDS')), 'TELEGRAM_*'],
        ['WhatsApp Cloud', Boolean(os.vault.resolve('WHATSAPP_VERIFY_TOKEN') && os.vault.resolve('WHATSAPP_ACCESS_TOKEN')), 'WHATSAPP_*'],
        ['Slack Events', Boolean(os.vault.resolve('SLACK_SIGNING_SECRET') && os.vault.resolve('SLACK_BOT_TOKEN')), 'SLACK_*'],
        ['Feishu (Lark)', Boolean(os.vault.resolve('FEISHU_WEBHOOK_URL') || (os.vault.resolve('FEISHU_APP_ID') && os.vault.resolve('FEISHU_APP_SECRET'))), 'FEISHU_*'],
        ['Discord Gateway', Boolean(os.vault.resolve('DISCORD_BOT_TOKEN') || os.vault.resolve('DISCORD_WEBHOOK_URL')), 'DISCORD_*'],
        ['Mesh Secret', Boolean(os.vault.resolve('SOVEREIGN_MESH_SECRET')), 'SOVEREIGN_MESH_SECRET'],
      ]
      console.log(`=== Nyx OS v${NYX_OS_VERSION} Doctor ===`)
      console.log(`Home:       ${os.homeDir}`)
      console.log(`Vault Keys: ${os.vault.listVaultKeys().length}`)
      console.log(`Services:   ${os.kernel.listServices().length}`)
      console.log(`Weapons:    ${os.tools.list().length}`)
      for (const [label, ok, detail] of checks) {
        console.log(`  ${ok ? '[ok]  ' : '[miss]'} ${label} (${detail})`)
      }
      for (const line of describeClosedChannels(os.channels.listAccess())) console.log(`  [note] ${line}`)
    } finally {
      await os.shutdown()
    }
    return
  }

  if (cmd === 'ask') {
    const role = readFlag(argv, '--role') as ModelRoleId | undefined
    const routeOverride = readFlag(argv, '--route')
    const promptParts: string[] = []
    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i] ?? ''
      if (tok === '--role' || tok === '--route' || tok === '--home') { i += 1; continue }
      if (tok === '--yes') continue
      promptParts.push(tok)
    }
    const prompt = promptParts.join(' ').trim()
    if (prompt.length === 0) {
      console.error('Usage: nyx ask [--role R] [--route M] [--yes] "<prompt>"')
      process.exit(1)
    }
    const approveAll = argv.includes('--yes')
    const canAnswer = approveAll || (process.stdin.isTTY === true && process.stderr.isTTY === true)
    const os = await createNyxOs({
      homeDir: resolveHome(argv),
      enableTelegramPolling: false,
      enableDiscordGateway: false,
      enableFeishuWs: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
      // With nobody to answer, a risky step is refused at once instead of waiting for an approval.
      sentinelBlockOnAsk: canAnswer,
    })
    if (canAnswer) answerApprovalsInTerminal(os, { approveAll })
    try {
      const res = await os.agent.chat({
        message: prompt,
        ...(role === undefined ? {} : { role }),
        ...(routeOverride === undefined ? {} : { routeOverride }),
        onEvent: (ev) => {
          if (ev.type === 'text-delta') process.stdout.write(ev.delta)
        },
      })
      if (!res.text.endsWith('\n')) process.stdout.write('\n')
    } finally {
      await os.shutdown()
    }
    return
  }

  if (cmd === 'up') {
    const host = readFlag(argv, '--host')
    const portStr = readFlag(argv, '--port')
    const port = portStr !== undefined ? Number(portStr) : undefined
    const goalsEveryMs = Number(process.env.NYX_GOALS_EVERY_MS ?? '30000')
    const os = await createNyxOs({
      homeDir: resolveHome(argv),
      ...(host === undefined ? {} : { host }),
      ...(port !== undefined && Number.isFinite(port) ? { port } : {}),
      ...(Number.isFinite(goalsEveryMs) && goalsEveryMs >= 0 ? { goalsEveryMs } : {}),
    })
    await os.listen()
    const displayHost = (host ?? process.env.NYX_HOST ?? '127.0.0.1') === '0.0.0.0'
      ? '127.0.0.1'
      : (host ?? process.env.NYX_HOST ?? '127.0.0.1')
    const actualPort = os.http.port ?? 3080
    console.log(`Nyx OS v${NYX_OS_VERSION} online — ${os.tools.list().length} native weapons mounted across ${os.kernel.listServices().length} services.`)
    const url = publicUrl(os.homeDir, displayHost, actualPort)
    console.log(os.auth.isSetUp
      ? `Open Nyx: ${url}/`
      : `Set up your sign-in here: ${url}/setup#token=${os.http.authToken}`)
    console.log(`Healthcheck: http://${displayHost}:${actualPort}/api/health`)
    for (const line of describeClosedChannels(os.channels.listAccess())) console.log(`Note: ${line}`)
    if (router !== undefined) watchWayOut(router, (title, body, urgency) => { void os.pulse.notify({ title, body, urgency, source: 'way-out' }).catch(() => undefined) }, Number(process.env.NYX_EGRESS_LOOK_MS ?? 30_000))

    const stop = async (): Promise<void> => {
      await os.shutdown()
      process.exit(0)
    }
    process.once('SIGINT', () => { void stop() })
    process.once('SIGTERM', () => { void stop() })
    return
  }

  console.error(`Unknown command "${cmd}". Run "nyx help".`)
  process.exit(1)
}

main().catch((err) => {
  console.error('[nyx fatal]', err instanceof Error ? err.stack ?? err.message : String(err))
  process.exit(1)
})

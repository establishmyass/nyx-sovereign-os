#!/usr/bin/env node
/**
 * Standalone Nyx OS CLI binary (`nyx up|setup|ask|doctor|vault|backup|restore|version`).
 * @module @nyx-os/cli/bin
 */

import { NyxAuthService, qrText } from '@nyx-os/auth'
import { CredentialsVault, NyxKernel, SettingsStore, publicAddress, readWayOut, withReasons } from '@nyx-os/kernel'
import { NyxMemoryService } from '@nyx-os/memory'
import type { ModelRoleId } from '@nyx-os/router'
import { giveReadySkills } from '@nyx-os/web'
import type { WorkspaceAddress } from '@nyx-os/workspace'
import { homedir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { finishDeviceReset, holdHome } from './backup.ts'
import {
  NYX_OS_VERSION,
  createNyxOs,
  describeClosedChannels,
  exportSovereignBackup,
  importSovereignBackup,
} from './index.ts'
import { memoryPlaces } from './her-memory.ts'
import { installTimingLine } from './install-timing.ts'
import { SetupStopped } from './setup-questions.ts'
import { SetupProblem, missingParts, runSetup } from './setup.ts'
import { answerApprovalsInTerminal } from './terminal-approvals.ts'
import { watchWayOut } from './way-out-watch.ts'

/** Without a container, walls keep her programs apart. An owner who doesn't want them is asked before each command instead. */
const WALLS = process.env.NYX_WALLS?.trim().toLowerCase() !== 'off'

function readFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

/** Whole, because Git and her programs run in other folders. */
function resolveHome(argv: readonly string[]): string {
  return resolve(readFlag(argv, '--home') ?? process.env.NYX_HOME ?? process.env.SOVEREIGN_HOME ?? join(homedir(), '.nyx-os'))
}

/** How the owner calls her here: `nyx` where that command is, and otherwise the way that works in this folder. */
function howToCall(argv: readonly string[]): string {
  const program = process.argv[1] ?? ''
  // The server's own `nyx` runs this program in her container and asks for no hint.
  if (argv.includes('--no-hint') || basename(program) !== 'bin.js') return 'nyx'
  const near = relative(process.cwd(), program)
  return `node ${near.startsWith('..') ? program : near}`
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
  const vault = new CredentialsVault({ homeDir })
  finishDeviceReset(homeDir, vault)
  kernel.provide('vault', vault)
  const auth = await kernel.mount(new NyxAuthService({
    dbPath: join(homeDir, 'state', 'auth.sqlite'),
    publicOrigin: () => publicUrl(homeDir, '127.0.0.1', 3080),
    ...(process.env.NYX_CLAIM_DIR ? { claimDirectory: process.env.NYX_CLAIM_DIR } : {}),
  }))
  try {
    switch (argv[1] ?? 'status') {
      case 'first-link': {
        // sovereignctl also checks the host terminal before allocating a pty for this process.
        if (!process.stdout.isTTY || !process.stdin.isTTY) throw new Error('Use nyx link in a private terminal.')
        const address = publicUrl(homeDir, '127.0.0.1', 3080)
        if (argv[2] !== address) throw new Error('The server address changed. Run nyx link again.')
        const link = auth.firstLink()
        if (link === undefined) {
          console.log(`${address}/`)
          if (!auth.isSetUp) console.log('Choose your password in the server terminal with nyx setup password.')
        } else {
          console.log('Private, for 10 minutes. Do not share, record or sync your clipboard.')
          console.log(link)
        }
        return
      }
      case 'revoke-link':
        auth.revokeFirstLink()
        console.log('Any outstanding first sign-in link has been revoked.')
        return
      case 'close-first-install':
        auth.closeFirstInstall()
        return
      case 'status': {
        console.log(auth.isSetUp
          ? `Set up. ${auth.listDevices().length} device(s) signed in, ${auth.recoveryCodesLeft()} recovery code(s) left.`
          : 'Not set up yet. Run: nyx setup')
        // The VPS doctor invokes auth status in its running container.
        const timing = installTimingLine(homeDir)
        if (timing) console.log(timing)
        return
      }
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
          console.error('This removes your password, authenticator app, recovery codes and every signed-in device. Nyx keeps memory and files.\nRun "nyx auth reset --yes" to go on.')
          process.exitCode = 1
          return
        }
        auth.reset()
        console.log('Your old sign-in is gone, and every device is signed out. Choose a new password with: nyx setup')
        return
      default:
        console.error('Usage: nyx auth status | devices | add-device <name> | remove-device <id>|--all | reset --yes')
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
    console.log(`Memory is in ${folder}: ${memory.items().length} files.\n${hasHistory ? 'Git keeps its history there.' : `There is no history of it. ${why}`}`)
    for (const problem of problems) console.log(`  ${problem.path ?? problem.id ?? 'All of them'}: ${problem.why}`)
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
      '  nyx up [--host 127.0.0.1] [--port 3080]       Start Nyx and the messaging services',
      '  nyx setup [part]                              Set up the domain, password, model, search, permissions, mail and plugins',
      '  nyx ask [--role R] [--route M] [--yes] "<prompt>"  Run one turn and print the reply.',
      '                                                Asks here before a risky step. --yes approves them all',
      '  nyx doctor                                    Check Node, keys, messaging services and workspace isolation',
      '  nyx address                                   Print the server address',
      '  nyx auth status | devices | remove-device <id> | reset --yes',
      '                                                Your sign-in, and the way back in if you lose your phone',
      '  nyx vault list | set <KEY> <VALUE> | delete <KEY>',
      '  nyx memory status | rebuild                   Check the memory folder or rebuild its index',
      '  nyx backup [--out <file.nyxbak>] [--passphrase <pw>]',
      '  nyx restore <file.nyxbak> [--passphrase <pw>]',
      '  nyx version                                   Print Nyx OS version',
      '',
      'With --home <folder> a command works with the Nyx whose memory and keys are in that folder, and not with ~/.nyx-os.',
    ].join('\n'))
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
    const homeDir = resolveHome(argv)
    if (argv.includes('--check')) {
      const missing = await missingParts({ homeDir })
      console.log(missing.length === 0 ? 'Nothing is missing.' : `Missing: ${missing.join(', ')}`)
      process.exitCode = missing.length === 0 ? 0 : 1
      return
    }
    // A failed lock is not permission to overwrite a live server's configuration.
    const release = holdHome(homeDir)
    if (release === undefined) {
      console.error('Nyx is running with this data directory. Stop Nyx first, and then run it again.')
      process.exitCode = 1
      return
    }
    // While she waits for somebody else, no question is there that could hear Ctrl-C.
    const nyx = howToCall(argv)
    const home = readFlag(argv, '--home') === undefined ? '' : ` --home ${readFlag(argv, '--home')}`
    const wayOn = (words: string): string => words.replace('nyx setup', `${nyx} setup${home}`)
    process.once('SIGINT', () => {
      console.error(`\n\n${wayOn(new SetupStopped().message)}`)
      process.exit(130)
    })
    const [part, value] = argv.slice(1).filter((word, index, all) => !word.startsWith('--') && all[index - 1] !== '--home')
    const installClock = argv.find(word => word.startsWith('--install-clock='))?.slice('--install-clock='.length)
    try {
      await runSetup({ homeDir, firstInstall: part === 'domain' && argv.includes('--first-install'), ...(installClock ? { installClock } : {}), ...(part === undefined ? {} : { part }), ...(value === undefined ? {} : { value }) })
      if (!argv.includes('--no-hint')) console.log(`Start Nyx with: ${nyx} up${home}\nThen open the displayed address and sign in.`)
    } catch (error) {
      if (!(error instanceof SetupStopped || error instanceof SetupProblem)) throw error
      console.error(`\n${wayOn(error.message)}`)
      process.exitCode = error instanceof SetupStopped ? 130 : 1
    } finally {
      release()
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
    console.log(`Restored ${res.restoredFiles} file(s) into ${res.homeDir}. Sign in again on each device and reconnect your computers.${res.before === undefined ? '' : `\nWhat was there before is in ${res.before}. Take out what you still need, and delete it when everything is right.`}`)
    process.exitCode = 0
    return
  }

  if (cmd === 'doctor') {
    const os = await createNyxOs({
      homeDir: resolveHome(argv),
      walls: WALLS,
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
      console.log(`Tools:      ${os.tools.list().length}`)
      const timing = installTimingLine(os.homeDir)
      if (timing) console.log(timing)
      for (const [label, ok, detail] of checks) {
        console.log(`  ${ok ? '[ok]  ' : '[miss]'} ${label} (${detail})`)
      }
      const { kind, problem } = os.workspace.describe()
      console.log(`  ${kind === 'open' || problem !== '' ? '[note]' : '[ok]  '} Workspace: ${kind === 'container' ? 'isolated container' : kind === 'walls' ? 'isolated with Bubblewrap' : 'no isolation, commands require approval'}${problem === '' ? '' : `. ${problem}`}`)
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
      walls: WALLS,
      enableTelegramPolling: false,
      enableDiscordGateway: false,
      enableFeishuWs: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
      // With nobody to answer, a risky step is refused at once instead of waiting for an approval.
      sentinelBlockOnAsk: canAnswer,
    })
    giveReadySkills(os.agent, os.kernel.require<SettingsStore>('settings'))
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
      walls: WALLS,
      ...(host === undefined ? {} : { host }),
      ...(port !== undefined && Number.isFinite(port) ? { port } : {}),
      ...(Number.isFinite(goalsEveryMs) && goalsEveryMs >= 0 ? { goalsEveryMs } : {}),
      modelsEveryMs: 60_000,
    })
    giveReadySkills(os.agent, os.kernel.require<SettingsStore>('settings'))
    await os.listen()
    const displayHost = (host ?? process.env.NYX_HOST ?? '127.0.0.1') === '0.0.0.0'
      ? '127.0.0.1'
      : (host ?? process.env.NYX_HOST ?? '127.0.0.1')
    const actualPort = os.http.port ?? 3080
    console.log(`Nyx OS v${NYX_OS_VERSION} online — ${os.tools.list().length} tools in ${os.kernel.listServices().length} services.`)
    const url = publicUrl(os.homeDir, displayHost, actualPort)
    console.log(os.auth.isSetUp
      ? `Open Nyx: ${url}/`
      : 'No owner has been set up. Use "nyx link" on your server or choose a password with "nyx setup password" while Nyx is stopped.')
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

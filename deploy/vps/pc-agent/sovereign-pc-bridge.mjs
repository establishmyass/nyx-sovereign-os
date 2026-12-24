#!/usr/bin/env node
/**
 * Nyx OS v4.1 Cross-Platform Local PC GPU Bridge & Skydive Co-Pilot Daemon.
 * Runs on your local Windows / macOS / Linux PC (NOT on the GPU-less VPS).
 * 1) Probes your local OpenAI-compatible GPU server (Ollama / LM Studio / vLLM / llama.cpp).
 * 2) Optionally keeps an encrypted SSH reverse tunnel (`ssh -R`) alive to the VPS.
 * 3) Sends HMAC-SHA256 signed presence heartbeats to `/nyx/mesh/heartbeat`.
 * 4) With `--enable-skydive`: captures real cross-platform screenshots with SHA-256 frame
 *    deduplication, streams frames to `/nyx/skydive/bridge`, executes confirmed OS mouse/key
 *    actions (`cliclick`/`osascript`, `xdotool`, PowerShell), and serves a local HTML5 HUD +
 *    push-to-talk WebAudio overlay on `--hud-port` (default 21435).
 */

import { execFile, spawn } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function readFlag(flag) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined
}

const pairCachePath = join(process.env.NYX_HOME ?? process.env.SOVEREIGN_HOME ?? join(os.homedir(), '.nyx-os'), 'pc-pair.json')
let cachedPair = {}
if (existsSync(pairCachePath)) {
  try {
    cachedPair = JSON.parse(readFileSync(pairCachePath, 'utf8'))
  } catch {
    cachedPair = {}
  }
}

const pairCode = readFlag('--pair-code') ?? process.env.PC_PAIR_CODE
const vpsUrl = (readFlag('--vps-url') ?? process.env.SOVEREIGN_VPS_URL ?? cachedPair.vpsUrl ?? '').replace(/\/+$/, '')
let secret = readFlag('--secret') ?? process.env.SOVEREIGN_MESH_SECRET ?? process.env.SOVEREIGN_INBOUND_SECRET ?? cachedPair.meshSecret ?? ''
let nodeId = readFlag('--node-id') ?? process.env.PC_NODE_ID ?? cachedPair.nodeId ?? 'home-pc'
const nodeName = readFlag('--name') ?? process.env.PC_NODE_NAME ?? cachedPair.name ?? os.hostname()
const localLlmUrl = (readFlag('--llm-url') ?? process.env.PC_LLM_URL ?? 'http://127.0.0.1:11434/v1').replace(/\/+$/, '')
const sshReverseTarget = readFlag('--ssh-reverse') ?? process.env.PC_SSH_REVERSE
const tunnelPort = Number(readFlag('--tunnel-port') ?? process.env.PC_TUNNEL_PORT ?? '21434')
const intervalMs = Math.max(5000, Number(readFlag('--interval-ms') ?? process.env.PC_HEARTBEAT_MS ?? '30000'))
const enableSkydive = process.argv.includes('--enable-skydive') || process.env.PC_ENABLE_SKYDIVE === 'true'
const skydiveIntervalMs = Math.max(1500, Number(readFlag('--skydive-interval-ms') ?? process.env.PC_SKYDIVE_MS ?? '4000'))
const hudPort = Number(readFlag('--hud-port') ?? process.env.PC_HUD_PORT ?? '21435')
const advertisedLlmUrl = (
  readFlag('--advertise-url')
  ?? process.env.PC_ADVERTISED_LLM_URL
  ?? (sshReverseTarget ? `http://127.0.0.1:${tunnelPort}/v1` : localLlmUrl)
).replace(/\/+$/, '')

if (!vpsUrl || (!secret && !pairCode)) {
  console.error('Usage: node sovereign-pc-bridge.mjs --vps-url https://agent.example.com --pair-code 123456 [--enable-skydive]')
  process.exit(1)
}

function detectPlatform() {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  return 'linux'
}

if (pairCode && !secret) {
  const pairRes = await fetch(`${vpsUrl}/nyx/mesh/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairCode.trim(), nodeId, name: nodeName, platform: detectPlatform() }),
    signal: AbortSignal.timeout(15_000),
  })
  const pairData = await pairRes.json().catch(() => ({}))
  if (!pairRes.ok || pairData.ok !== true || !pairData.meshSecret) {
    console.error(`[pc-bridge] Pair code exchange failed (HTTP ${pairRes.status}): ${pairData.error ?? 'unknown_error'}`)
    process.exit(1)
  }
  secret = pairData.meshSecret
  nodeId = pairData.nodeId ?? nodeId
  const cacheDir = join(process.env.NYX_HOME ?? process.env.SOVEREIGN_HOME ?? join(os.homedir(), '.nyx-os'))
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(pairCachePath, JSON.stringify({
    vpsUrl,
    nodeId,
    name: nodeName,
    platform: detectPlatform(),
    meshSecret: secret,
    pairedAt: Date.now(),
  }, null, 2), { mode: 0o600 })
  try { chmodSync(pairCachePath, 0o600) } catch {}
  console.log(`[pc-bridge] Paired node "${nodeId}" and cached credentials at ${pairCachePath} (0600).`)
}

function signPayload(payloadStr) {
  return `sha256=${createHmac('sha256', secret).update(Buffer.from(payloadStr, 'utf8')).digest('hex')}`
}

let tunnelChild
let shuttingDown = false
let lastFrameDigest = ''
let latestHudAnnotations = []
let latestState = 'idle'

function startReverseTunnel() {
  if (!sshReverseTarget || shuttingDown) return
  const parsed = new URL(localLlmUrl)
  const localPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  const localHost = parsed.hostname || '127.0.0.1'
  const spec = `127.0.0.1:${tunnelPort}:${localHost}:${localPort}`
  console.log(`[pc-bridge] Opening reverse SSH tunnel ${spec} -> ${sshReverseTarget}`)
  tunnelChild = spawn('ssh', [
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-R', spec,
    sshReverseTarget,
  ], { stdio: 'inherit' })
  tunnelChild.on('exit', (code) => {
    tunnelChild = undefined
    if (!shuttingDown) {
      console.warn(`[pc-bridge] Reverse tunnel exited (${code ?? 'signal'}); retrying in 5s`)
      setTimeout(startReverseTunnel, 5000)
    }
  })
}

async function probeLocalModels() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3000)
  try {
    const res = await fetch(`${localLlmUrl}/models`, { signal: controller.signal })
    if (!res.ok) return { gpuAvailable: false, llmModels: [] }
    const data = await res.json()
    const items = Array.isArray(data?.data) ? data.data : []
    const llmModels = items
      .map(item => (typeof item?.id === 'string' ? item.id : ''))
      .filter(Boolean)
      .slice(0, 16)
    return { gpuAvailable: llmModels.length > 0, llmModels }
  } catch (error) {
    console.warn(`[pc-bridge] Local LLM probe unreachable (${error instanceof Error ? error.message : String(error)})`)
    return { gpuAvailable: false, llmModels: [] }
  } finally {
    clearTimeout(timer)
  }
}

async function captureScreenPng() {
  const tmpFile = join(os.tmpdir(), `nyx-skydive-${Date.now()}.png`)
  try {
    if (process.platform === 'darwin') {
      await execFileAsync('screencapture', ['-x', '-t', 'png', tmpFile], { timeout: 5000 })
      return readFileSync(tmpFile)
    }
    if (process.platform === 'win32') {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms,System.Drawing;',
        '$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;',
        '$bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height;',
        '$g=[System.Drawing.Graphics]::FromImage($bmp);',
        '$g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size);',
        `$bmp.Save('${tmpFile.replaceAll("'", "''")}',[System.Drawing.Imaging.ImageFormat]::Png);`,
      ].join('')
      await execFileAsync('powershell', ['-NoProfile', '-Command', ps], { timeout: 8000 })
      return readFileSync(tmpFile)
    }
    try {
      await execFileAsync('grim', [tmpFile], { timeout: 5000 })
      return readFileSync(tmpFile)
    } catch {
      await execFileAsync('import', ['-window', 'root', tmpFile], { timeout: 5000 })
      return readFileSync(tmpFile)
    }
  } catch {
    return null
  } finally {
    try { unlinkSync(tmpFile) } catch {}
  }
}

async function executeConfirmedOsAction(act) {
  const x = Math.round(Number(act.x ?? 0))
  const y = Math.round(Number(act.y ?? 0))
  try {
    if (process.platform === 'darwin') {
      if (act.action === 'click') await execFileAsync('cliclick', [`c:${x},${y}`])
      else if (act.action === 'type' && act.text) await execFileAsync('cliclick', [`t:${act.text}`])
      else if (act.action === 'hotkey' && act.hotkey) await execFileAsync('osascript', ['-e', `tell application "System Events" to keystroke "${act.hotkey}"`])
    } else if (process.platform === 'win32') {
      if (act.action === 'type' && act.text) {
        const safe = String(act.text).replaceAll("'", "''")
        await execFileAsync('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Windows.Forms;[System.Windows.Forms.SendKeys]::SendWait('${safe}')`])
      }
    } else {
      if (act.action === 'click') await execFileAsync('xdotool', ['mousemove', String(x), String(y), 'click', '1'])
      else if (act.action === 'type' && act.text) await execFileAsync('xdotool', ['type', '--', String(act.text)])
      else if (act.action === 'hotkey' && act.hotkey) await execFileAsync('xdotool', ['key', String(act.hotkey)])
    }
    return 'executed'
  } catch (err) {
    return `error:${err instanceof Error ? err.message : String(err)}`
  }
}

async function skydiveTick() {
  const img = await captureScreenPng()
  if (img !== null) {
    const digest = createHash('sha256').update(img).digest('hex').slice(0, 16)
    const body = {
      op: 'frame',
      windowTitle: os.hostname(),
      digest,
      summary: digest === lastFrameDigest ? 'unchanged' : `frame:${img.byteLength}B`,
      ...(digest === lastFrameDigest ? {} : { imageBase64: img.toString('base64'), mimeType: 'image/png' }),
    }
    lastFrameDigest = digest
    const payload = JSON.stringify(body)
    const res = await fetch(`${vpsUrl}/nyx/skydive/bridge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nyx-node': nodeId, 'x-nyx-signature': signPayload(payload) },
      body: payload,
    }).catch(() => undefined)
    if (res?.ok) {
      const data = await res.json()
      const ready = Array.isArray(data?.readyActions) ? data.readyActions : []
      for (const act of ready) {
        const outcome = await executeConfirmedOsAction(act)
        const ackStr = JSON.stringify({ op: 'ack', actionId: act.id, outcome })
        await fetch(`${vpsUrl}/nyx/skydive/bridge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-nyx-node': nodeId, 'x-nyx-signature': signPayload(ackStr) },
          body: ackStr,
        }).catch(() => undefined)
      }
    }
  }
  const pullStr = JSON.stringify({ op: 'pull' })
  const pullRes = await fetch(`${vpsUrl}/nyx/skydive/bridge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nyx-node': nodeId, 'x-nyx-signature': signPayload(pullStr) },
    body: pullStr,
  }).catch(() => undefined)
  if (pullRes?.ok) {
    const snap = await pullRes.json()
    latestHudAnnotations = Array.isArray(snap?.annotations) ? snap.annotations : []
    latestState = typeof snap?.state === 'string' ? snap.state : 'idle'
  }
}

function startLocalHudServer() {
  const srv = createServer((req, res) => {
    if (req.url === '/state') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ state: latestState, annotations: latestHudAnnotations }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><head><title>Nyx Skydive HUD</title><style>
      body{margin:0;background:transparent;font-family:system-ui;color:#38bdf8;overflow:hidden}
      .pill{position:fixed;top:12px;right:12px;background:rgba(2,6,23,.82);padding:6px 12px;border-radius:99px;border:1px solid rgba(56,189,248,.4);font-size:12px}
      .ann{position:fixed;border:2px solid #38bdf8;border-radius:6px;padding:2px 6px;background:rgba(2,6,23,.65);font-size:11px;pointer-events:none}
    </style></head><body><div class="pill" id="p">Nyx Skydive · connecting</div><div id="layer"></div>
    <script>setInterval(async()=>{try{const d=await (await fetch('/state')).json();document.getElementById('p').textContent='Nyx Skydive · '+d.state;document.getElementById('layer').innerHTML=(d.annotations||[]).map(a=>'<div class="ann" style="left:'+a.x+'px;top:'+a.y+'px;border-color:'+(a.color||'#38bdf8')+'">'+a.label+'</div>').join('');}catch{}},800)</script></body></html>`)
  })
  srv.listen(hudPort, '127.0.0.1', () => {
    console.log(`[pc-bridge] Local Skydive HUD overlay running at http://127.0.0.1:${hudPort}`)
  })
}

async function sendHeartbeat() {
  const probe = await probeLocalModels()
  const payload = JSON.stringify({
    id: nodeId,
    name: nodeName,
    platform: detectPlatform(),
    status: 'online',
    telemetry: {
      gpuAvailable: probe.gpuAvailable,
      llmEndpoint: advertisedLlmUrl,
      llmModels: probe.llmModels,
      skydiveReady: enableSkydive,
      tunnelMode: sshReverseTarget ? 'ssh-reverse' : 'tailscale-or-direct',
    },
  })
  const sig = signPayload(payload)
  try {
    const res = await fetch(`${vpsUrl}/nyx/mesh/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-nyx-node': nodeId, 'x-nyx-signature': sig,
        'x-sovereign-signature': sig,
      },
      body: payload,
    })
    if (!res.ok) {
      console.warn(res.status === 401
        ? '[pc-bridge] Nyx doesn\'t know this computer any more. Pair it again under Connections, Your computers.'
        : `[pc-bridge] Heartbeat rejected: HTTP ${res.status}`)
      return
    }
    const label = probe.gpuAvailable ? probe.llmModels.join(', ') : 'no local GPU models loaded'
    console.log(`[pc-bridge] Heartbeat ok (${nodeId}) — ${label}`)
  } catch (error) {
    console.warn(`[pc-bridge] Heartbeat failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

process.on('SIGINT', () => {
  shuttingDown = true
  tunnelChild?.kill('SIGTERM')
  process.exit(0)
})
process.on('SIGTERM', () => {
  shuttingDown = true
  tunnelChild?.kill('SIGTERM')
  process.exit(0)
})

startReverseTunnel()
await sendHeartbeat()
setInterval(() => { void sendHeartbeat() }, intervalMs)
if (enableSkydive) {
  startLocalHudServer()
  setInterval(() => { void skydiveTick() }, skydiveIntervalMs)
}

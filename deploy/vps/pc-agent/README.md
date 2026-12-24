# Local PC GPU Bridge (`sovereign-pc-bridge.mjs`)

Your VPS has **no GPU** and never hosts local model weights. Run this zero-dependency Node.js daemon on your **home PC** (Windows / macOS / Linux) running Ollama, LM Studio, vLLM, or llama.cpp so Nyx OS v4.1 routes `pc-gpu-preferred` and `sovereign-local` traffic to your home GPU while awake — and seamlessly falls back to **Claude Max / ChatGPT Pro / Gemini Ultra 5x / X Premium / DeepSeek API** whenever your PC sleeps.

## Option A: six digits (recommended)

In the app, open Devices, then Your computers, and press **Connect**. Run the line it shows on your PC, in the folder with Nyx's code, and then the one that it prints. Each PC gets a key of its own. When you remove a PC there, its key stops working at once, and the others go on.

`--enable-skydive` also lets her see the screen of this PC, and click or type there after your yes. Leave it out if you only want your GPU.

Open **Skydive Live** in the advanced view (`/cockpit`) and click **Make a 6-digit code**, then run:

```sh
node deploy/vps/pc-agent/sovereign-pc-bridge.mjs \
  --vps-url https://agent.example.com \
  --pair-code 123456 \
  --enable-skydive --hud-port 21435
```

Or pair first via the standalone CLI (caches `~/.nyx-os/pc-pair.json` with mode `0600`):

```sh
node packages/cli/dist/bin.js pair https://agent.example.com 123456
node deploy/vps/pc-agent/sovereign-pc-bridge.mjs --enable-skydive
```

## Option B — Tailscale Mesh (Explicit Secret)

```sh
SOVEREIGN_VPS_URL=https://agent.example.com \
SOVEREIGN_MESH_SECRET=<same-secret-as-vps-.env> \
PC_LLM_URL=http://127.0.0.1:11434/v1 \
PC_ADVERTISED_LLM_URL=http://<your-pc-tailscale-ip>:11434/v1 \
node deploy/vps/pc-agent/sovereign-pc-bridge.mjs
```

## Option C — Zero-Config SSH Reverse Tunnel

```sh
SOVEREIGN_VPS_URL=https://agent.example.com \
SOVEREIGN_MESH_SECRET=<same-secret-as-vps-.env> \
PC_LLM_URL=http://127.0.0.1:11434/v1 \
node deploy/vps/pc-agent/sovereign-pc-bridge.mjs --ssh-reverse user@your-vps
```

On the VPS `.env`, optionally set defaults:

```sh
SOVEREIGN_PC_LLM_URL=http://127.0.0.1:21434/v1
SOVEREIGN_PC_LLM_MODEL=qwen4-32b
```

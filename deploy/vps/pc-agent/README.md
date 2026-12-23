# Local PC GPU Bridge (`sovereign-pc-bridge.mjs`)

Your VPS has **no GPU** and never hosts local model weights. Run this zero-dependency Node.js daemon on your **home PC** (Windows / macOS / Linux) running Ollama, LM Studio, vLLM, or llama.cpp so Sovereign routes `pc-gpu-preferred` and `sovereign-local` traffic to your home GPU while awake — and seamlessly falls back to **Claude Max / ChatGPT Pro / Gemini Ultra 5x / X Premium / DeepSeek API** whenever your PC sleeps.

## Option A — Tailscale Mesh (Recommended)

```sh
SOVEREIGN_VPS_URL=https://agent.example.com \
SOVEREIGN_MESH_SECRET=<same-secret-as-vps-.env> \
PC_LLM_URL=http://127.0.0.1:11434/v1 \
PC_ADVERTISED_LLM_URL=http://<your-pc-tailscale-ip>:11434/v1 \
node deploy/vps/pc-agent/sovereign-pc-bridge.mjs
```

## Option B — Zero-Config SSH Reverse Tunnel

```sh
SOVEREIGN_VPS_URL=https://agent.example.com \
SOVEREIGN_MESH_SECRET=<same-secret-as-vps-.env> \
PC_LLM_URL=http://127.0.0.1:11434/v1 \
node deploy/vps/pc-agent/sovereign-pc-bridge.mjs --ssh-reverse user@your-vps
```

On the VPS `.env`, set:

```sh
SOVEREIGN_PC_LLM_URL=http://127.0.0.1:21434/v1
SOVEREIGN_PC_LLM_MODEL=qwen4-32b
```

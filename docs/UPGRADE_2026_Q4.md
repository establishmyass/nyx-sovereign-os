# Nyx Sovereign OS — Q4 2026 Architecture Upgrade Summary

This document maps all 7 upgraded modules implemented on `feat/new-core` for review, native desktop compilation, and further polish.

## Phase 1: Security Hardening, Autonomy Presets, Persona Cleanup & TUI
- **`packages/sentinel/src/default-policy.ts`**: Added 4-tier `AUTONOMY_PRESETS` (`ask-first`, `approve-for-me`, `turbo`, `full-access` with risk warning) mapped to Sentinel policy groups; removed Home Assistant IoT (`mesh_iot_control`) and forged template tool rules.
- **`packages/sentinel/src/agentcap.ts`**: Cryptographically signed (HMAC-SHA256), monotonically attenuated AGENTCAP capability tokens (`<0.2ms` verification) for sub-bot/worker delegation.
- **`packages/sentinel/src/quarantine.ts`**: True zero-tool Quarantine Model fixed-schema extractor + HMAC-signed non-strippable cross-bot Provenance envelopes.
- **`packages/kernel/src/egress-secrets-proxy.ts`**: Host-side Egress Secrets Proxy injecting Vault secrets strictly on allowlisted HTTPS hosts, blocking redirects, and scrubbing echoed secrets.
- **`packages/workspace/src/sandbox.ts`**: Fixed symlink escape via `realpathSync` ancestor resolution; hardened `bwrap` with `--die-with-parent`, `--new-session`, and optional `--unshare-net`.
- **`packages/forge/src/mcp-pinning.ts`**: Canonical SHA-256 `McpToolPinStore` to detect silent MCP tool definition Rug Pulls.
- **`packages/memory/src/persona.ts`**: Removed legacy `EARLIER_CHARACTERS` and `EARLIER_TITLE`; switched default avatar profile to machined titanium abstract geometry.
- **`packages/cli/src/index.ts` & `setup-tui.ts`**: Made daily budget cap strictly opt-in; added zero-dep Cyber-Minimalist dark-cool ANSI TUI primitives (`#22D3EE` / `#34D399` / `#F43F5E` / `#E2E8F0`).

## Phase 2: Search/Browser Fusion, Context Engineering, Family Workers & Git Memory Tree
- **`packages/adapters/src/search/keenable.ts`**: Keyless default Keenable `/v1/search` & `/v1/fetch` adapter (optional `KEENABLE_API_KEY` for 100k free/mo).
- **`packages/browser/src/ego-bridge.ts`**: `ego-linux` fusion — compact CDP AXTree (`@e1..@eN`), isolated `TaskSpace` disk checkpointing, `handoff`/`takeover` state machine, and fixed Linux `Control+v` paste shortcut.
- **`packages/agent/src/context-engine.ts`**: Model-Aware Context Profile + Scroll immutable Event Log + Memento note-anchored folding + CTXAgent self-controlled context operations.
- **`packages/agent/src/worker-orchestrator.ts`**: Grokbot-style non-blocking main chat + async background Workers with mid-run steering + shared-home Family sub-bots + RCR-Router role-conditioned context filtering.
- **`packages/router/src/adaptive-router.ts`**: Phase-aware `(model, reasoningEffort, maxRepairRounds)` routing + chance-constrained online contextual bandit enforcing a strict quality floor.
- **`packages/memory/src/hierarchical-tree.ts`**: Unified `nyx://` L0/L1/L2 progressive memory tree backed by human-readable Markdown + Git snapshots/rollback, Retain/Recall/Reflect conflict resolution, and 3-scope multi-bot isolation (`shared` / `private:<botId>` / `team:<a+b>`).

## Phase 3: External Connections & Local Companion Daemon
- **`packages/channels/src/channel-bus.ts`**: 3-layer Pluggable Channel Bus (`L1-native-api`, `L2-bridge`, `L3-visual-fallback`) decoupled from the sovereign control plane.
- **`packages/computer/src/companion-daemon.ts`**: Skydive-inspired `LocalCompanionController` enforcing zero-latency physical mouse/keyboard yield, double-Escape emergency stop, and transparent overlay annotations.

## Phase 4: Cyber-Minimalist Theme, Mechanical Kinetic Avatar, Solid 2.0 & Tauri 2
- **`packages/web/app/js/face-drawing.js` & `app.css` & `index.html`**: Replaced cartoon animal avatars with Mechanical / Classical-Physics Abstract Kinetic SVG (machined threads, deep lacquer enamel, points/lines/planes) and Cyber-Minimalist dark-cool theme (`#0B0E14` / `#22D3EE` / `#34D399` / `#F43F5E`).
- **`packages/web/solid-app/`**: Solid 2.0 + Vite 8 (Rolldown) 5-view shell scaffold with non-blocking Active Workers strip, mid-run steering, and silent-motion toggle.
- **`apps/desktop/src-tauri/` & `docs/desktop-release.workflow.yml`**: Tauri 2 Rust desktop host + Local Companion Daemon state commands + transparent overlay window + GitHub Actions cross-platform pre-built Release workflow (move `docs/desktop-release.workflow.yml` to `.github/workflows/desktop-release.yml` locally to activate CI).

## Verification Commands
```bash
pnpm run build
npx vitest run packages/sentinel/tests/phase1-security.spec.ts packages/cli/tests/phase2-3-frontier.spec.ts packages/cli/tests/setup.spec.ts
```

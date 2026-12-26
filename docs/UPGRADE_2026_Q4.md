# Nyx Sovereign OS — Q4 2026 Architecture Upgrade Summary

This document maps all upgraded modules across Phases 1–4, now integrated on `main` with automated tests, brand asset generation, Solid 2.0 web shell, and Tauri 2 native desktop compilation.

## Phase 1: Security Hardening, Autonomy Presets, Persona Cleanup & TUI
- **`packages/sentinel/src/default-policy.ts`**: Added 4-tier `AUTONOMY_PRESETS` (`ask-first`, `approve-for-me`, `turbo`, `full-access` with risk warning) mapped to Sentinel policy groups; removed Home Assistant IoT (`mesh_iot_control`) and forged template tool rules.
- **`packages/sentinel/src/agentcap.ts`**: Cryptographically signed (HMAC-SHA256), monotonically attenuated AGENTCAP capability tokens (`<0.2ms` verification) for sub-bot/worker delegation.
- **`packages/sentinel/src/quarantine.ts`**: True zero-tool Quarantine Model fixed-schema extractor + HMAC-signed non-strippable cross-bot Provenance envelopes.
- **`packages/kernel/src/egress-secrets-proxy.ts`**: Host-side Egress Secrets Proxy injecting Vault secrets strictly on allowlisted HTTPS hosts, blocking redirects, and scrubbing echoed secrets.
- **`packages/workspace/src/sandbox.ts`**: Fixed symlink escape via `realpathSync` ancestor resolution; hardened `bwrap` with `--die-with-parent`, `--new-session`, and optional `--unshare-net`.
- **`packages/forge/src/mcp-pinning.ts`**: Canonical SHA-256 `McpToolPinStore` to detect silent MCP tool definition Rug Pulls.
- **`packages/memory/src/persona.ts`**: Removed legacy `EARLIER_CHARACTERS` and `EARLIER_TITLE`; retained 12×12×12×8 geometric/organic avatar ID space with clean migration safety.
- **`packages/cli/src/index.ts` & `setup-tui.ts`**: Made daily budget cap strictly opt-in; added zero-dep Cyber-Minimalist dark-cool ANSI TUI primitives (`#22D3EE` / `#34D399` / `#F43F5E` / `#E2E8F0`) and streamlined 6-step first-run flow.

## Phase 2: Search/Browser Fusion, Context Engineering, Family Workers & Git Memory Tree
- **`packages/adapters/src/search/keenable.ts`**: Keyless default Keenable `/v1/search` & `/v1/fetch` adapter (optional `KEENABLE_API_KEY` for 100k free/mo).
- **`packages/browser/src/ego-bridge.ts`**: `ego-linux` fusion — compact CDP AXTree (`@e1..@eN`), isolated `TaskSpace` disk checkpointing, `handoff`/`takeover` state machine, and fixed Linux `Control+v` paste shortcut.
- **`packages/agent/src/context-engine.ts`**: Model-Aware Context Profile + Scroll immutable Event Log + Memento note-anchored folding + CTXAgent self-controlled context operations.
- **`packages/agent/src/worker-orchestrator.ts`**: Grokbot-style non-blocking main chat + async background Workers with mid-run steering + shared-home Family sub-bots + RCR-Router role-conditioned context filtering.
- **`packages/router/src/adaptive-router.ts`**: Phase-aware `(model, reasoningEffort, maxRepairRounds)` routing + chance-constrained online contextual bandit enforcing a strict quality floor.
- **`packages/memory/src/hierarchical-tree.ts`**: Unified `nyx://` L0/L1/L2 progressive memory tree backed by human-readable Markdown + Git snapshots/rollback, Retain/Recall/Reflect conflict resolution, and 3-scope multi-bot isolation (`shared` / `private:<botId>` / `team:<a+b>`).

## Phase 3: External Connections & Local Companion Daemon
- **`packages/channels/src/channel-bus.ts`**: 3-layer Pluggable Channel Bus (`L1-native-api`, `L2-bridge`, `L3-visual-fallback`) decoupled from the sovereign control plane.
- **`packages/computer/src/companion-daemon.ts`**: Skydive-inspired `LocalCompanionController` enforcing zero-latency physical mouse/keyboard yield, double-Escape emergency stop (`<=600ms`), and transparent overlay annotations.

## Phase 4: Living Filmic Avatar, Brand Asset Pipeline, Solid 2.0 Web Shell & Tauri 2 Desktop
- **Living Filmic Avatar & Strict-CSP Motion (`packages/web/app/js/face-drawing.js`, `face.js`, `look.js`, `app.css`, `docs/pictures/nyx.svg`)**: Analog-anime living avatar with muted filmic low-saturation palettes, cel-shaded depth, comic-inked pupil-less eyes, no speech bubbles or manual mode toggle buttons, autonomous runtime-state/time-of-day micro-moods, tactile press/squish/jump/pet/gaze reactions, and strict-CSP stylesheet motion rules (`style-src 'self'`).
- **Brand Asset Pipeline (`scripts/generate-brand-assets.py`)**: Renders `docs/pictures/nyx.svg` via `rsvg-convert` (with CairoSVG/Pillow fallbacks) into synced Web PWA (`packages/web/app/icons/{icon.svg,icon-512.png,icon-192.png,badge-96.png,maskable-512.png}`) and Desktop (`apps/desktop/assets/{icon.png,icon-mac.png,icon.ico,tray.png,trayTemplate.png,trayTemplate@2x.png}`) brand assets.
- **Solid 2.0 + Vite 8 Web Shell (`packages/web/solid-app/` & `packages/web/src/app-files.ts`)**: Completed Solid 2.0 (`solid-js@2`, `@solidjs/web@2`, `@solidjs/vite-plugin@3`) + Vite 8 (Rolldown) 5-view shell wired to live Nyx HTTP/SSE endpoints (non-blocking chat, active background workers with mid-run steering & cancellation, Family sub-bots, Git+Markdown `nyx://` memory tree retain & rollback, 3-layer Channel Bus, Local Companion status & Esc x2 emergency stop, 4-tier Sentinel autonomy presets), reusing `face-drawing.js` via `LivingAvatar` with `prefers-reduced-motion` support and served behind auth + strict CSP at `/next` when built.
- **Tauri 2 Native Desktop Host & Release CI (`apps/desktop/src-tauri/` & `.github/workflows/desktop-release.yml`)**: Completed Tauri 2 Rust host with `build.rs`, Tauri 2 window capabilities, system tray menu & hide-on-close lifecycle, `CompanionMachine` (immediate physical human yield, 600ms double-Escape emergency stop, overlay reticle management + transparent overlay window sync), platform AX/UIA/AT-SPI hooks, Rust unit tests (`cargo test`), verified Linux `.deb` release packaging, and activated `.github/workflows/desktop-release.yml`.

## Verification Commands
```bash
pnpm run build && pnpm run typecheck && pnpm run test && pnpm run lint && pnpm run verify:pure
node scripts/check-screens/check.mjs google-chrome
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
pnpm --dir packages/web/solid-app install && pnpm --dir packages/web/solid-app run typecheck && pnpm --dir packages/web/solid-app run build
```

---
name: project-goals
description: >-
  Overall project success criteria, quantitative release gates, evidence tiers,
  and subsystem scorecards for Nyx Sovereign OS. Use when defining milestones,
  deciding whether a feature or subsystem is complete, evaluating regressions,
  planning benchmarks, or when the user invokes /project-goals or asks how
  success is measured (项目目标、验收标准、质量门禁、子系统指标).
---

# Nyx Project Goals & Success Metrics (v6 Open-Core)

How we measure success for `nyx-sovereign-os` as a whole and for each subsystem.
Authoritative gates: `scripts/verify-open-core.mjs`, `.github/workflows/ci.yml`,
and `.github/workflows/clients.yml`.

## 1. Overall Project North Star

Nyx succeeds when a single owner can:
1. **Deploy sovereignly in ≤ 10 minutes:** from `deploy/vps/install.sh` on a
   fresh Ubuntu/Debian VPS through domain/TLS 1.3 + HTTP/3, owner enrollment,
   and first real answer—with zero external runtime dependencies, post-quantum
   cryptography (`ML-KEM-1024` / `ML-DSA-87` / `SHA3-512`), and Rust `nyx-sandbox`
   namespace isolation.
2. **Delegate real work reliably:** background goals and schedules finish
   multi-source work with verified `SHA3-512` receipts, survive timed windows
   via task-lifecycle leases / 24/7 autonomous mode, recover cleanly from
   restarts, and suspend safely whenever external effects are unconfirmed (`P5`).
3. **Trust every boundary:** zero unauthorized external effects, persistent P4
   taint guards blocking prompt-injection mutations/exfiltration, fail-closed
   egress routing (100% browser proxy + remote DNS when proxy enabled), and
   proxy-secret-free `.nyxpqbak` rollback across versions.
4. **Live in it continuously across devices:** 30 uninterrupted days of process
   stability (`< 25 MB` idle Go RSS) and consistent Web, Linux Desktop
   (`.AppImage`/`.deb` + `nyx-skydive`), Android (`.apk`), and CLI experiences
   (English & Simplified Chinese).

## 2. Four-Tier Evidence Ladder (Never Conflate Tiers)

Every claim of "passing" must name its evidence tier:

| Tier | What It Runs | What It Proves (and Does Not Prove) |
| --- | --- | --- |
| **T1. Deterministic Local** | `node scripts/verify-open-core.mjs`, `cargo test` (`core/nyx-sandbox`), `go vet ./... && go test -race -count=1 ./...` (`core/nyxd`, `open/cli`), C address-check unit test | Proves contracts, Open-Core purity, PQ crypto, taint/Sentinel isolation logic, crash recovery fixtures, and wire-format parsers. Does **not** prove live model quality or third-party provider behavior. |
| **T2. Real-Process & Live Binary** | Real `nyxd` + Caddy TLS 1.3/HTTP3 on target VPS, real `nyx-sandbox` userns/netns offline probe, real `fingerprint-chromium` + `Xvfb` C++ seed/anti-detect verification, real Code Plan CLI flag/stream probes, `.github/workflows/{ci,clients}.yml` | Proves real OS, namespace, browser kernel, CLI binary, and client artifact integration without paid LLM calls. Does **not** prove live model accuracy or real residential proxy latency. |
| **T3. Paid / Subscription Live Acceptance** | Real proxy + signed-in Code Plan or API Key end-to-end tasks with explicit spend caps and verified receipts/audits | Proves live model accuracy, tool-calling reliability, dynamic model discovery, and workflow autonomy under real provider behavior. |
| **T4. Field & Soak** | 30-day continuous VPS uptime (`0` crashes, `0` orphan Xvfb/Chrome processes), fresh public VPS timed install-to-first-answer (`≤ 10 min`), physical Android/Linux device verification | Proves continuous uptime, real network provisioning, and real device behavior. Short smoke runs never satisfy T4. |

## 3. Quantitative Release Gates

| Gate | Required Threshold | Verification Command / Artifact |
| --- | --- | --- |
| **Open-Core, PQ & Dependency Purity** | **0** violations; 100% EN->ZH i18n parity; all GH Actions pinned to 40-char SHA | `node scripts/verify-open-core.mjs` |
| **Concurrency & Sandbox Integrity** | **0** Go data races; **100%** Rust `nyx-sandbox` offline netns enforcement | `go test -race -count=1 ./...` & `cargo test` & live `nyx-sandbox check` |
| **Security, Taint & Egress Isolation** | **0** unauthorized external sends, **0** tainted autonomous mutations/exfils, **0** VPS IP/DNS leaks when proxy enabled | `sentinel_test.go`, `egress_test.go`, `pqcrypto_test.go` |
| **Live Direct & Autonomous Workflows (T3)** | **≥ 19/20** simple & **≥ 17/20** multi-source workflows with verified receipts once real model credentials are attached | Live owner/acceptance run with explicit spend caps |
| **Crash Recovery & Safe Suspension** | **100%** safe pause (`paused_owner` / `uncertain_delivery`) with zero automatic resend when delivery proof is missing | `pulse_test.go`, `mail_test.go`, `router_test.go`, `cairn_test.go` |
| **Backup & Rollback** | **100%** `.nyxpqbak` roundtrip excluding heavy binaries/caches and scrubbing `OUTBOUND_PROXY_PASSWORD`, revoking pre-restore sessions | `pqcrypto_test.go`, `server_test.go`, live `nyx backup` size check |
| **Fresh VPS Time-to-First-Answer (T4)** | **≤ 10 minutes** on a fresh public VPS | Timed public VPS drill via `deploy/vps/install.sh` |
| **Continuous Uptime (T4)** | **30 uninterrupted days** (`0` failed health probes, `0` orphan browsers) | Production health & systemd uptime telemetry |

## 4. Subsystem Scorecards

| Subsystem | Packages / Paths | Primary Success Signals | Key Checks |
| --- | --- | --- | --- |
| **Core Purity & Composition** | `kernel`, `slots`, `adapters`, `cli` | Zero external runtime deps; strict slot decoupling; clean startup & backup/restore | `pnpm run verify:pure`, `packages/cli/tests/backup*.spec.ts` |
| **Turn, Context & Goals** | `agent` | Durable replay after `SIGKILL`; bounded prompt-cache invalidation on 200-msg jobs; verified SHA-256 deliverables; loop/budget guards | `packages/agent/tests/harness.spec.ts`, `packages/cli/tests/long-job.spec.ts`, `scripts/acceptance/file-recovery.mjs`, `scripts/acceptance/post-write-crash.test.mjs`, `scripts/acceptance/restart.mjs` |
| **Memory & Learning Loop** | `memory` | Markdown-authoritative files + Git history; strict per-bot audience; 90-day decision expiry; local-example trial before adoption; 30-day delete/purge | `packages/memory/tests/learned.spec.ts`, `scripts/acceptance/learning.mjs` |
| **Model Routing & Accounting** | `router`, `llm` | Exact reservation before paid call; unsettled reservations never dropped; adaptive switch only after ≥ 40 judged runs & 90% confidence of 80% success; explicit route/priority respected | `packages/router/tests/{choice,learning}.spec.ts`, `scripts/acceptance/routing-pair.mjs` |
| **Sentinel, Auth & Payments** | `sentinel`, `auth`, `payments` | Strictest `touches` policy wins; device-signed server changes; external text marked across boundaries; single-attempt payment ledger with caps | `NYX_NEEDS_WALLS=1 pnpm test`, `scripts/acceptance/bot-work.mjs`, `scripts/acceptance/learning.mjs --privacy-only` |
| **Mail, Calendar & Delivery** | `packages/forge`, `packages/adapters/src/mail` | Real IMAP/CalDAV interoperability; one-time pre-DATA SMTP resume; read-only Sent reconciliation (Gmail/Outlook/Yahoo/AgentMail) with 30s/90s bounded checks; generic missing reply pauses safely | `scripts/check-mail/check.mjs`, `scripts/acceptance/mail-before-data.mjs`, `scripts/acceptance/mail-senders.mjs`, `scripts/try-day/recovery.mjs`, `packages/forge/tests/sent-recovery.spec.ts` |
| **Workspace & Coding Agents** | `packages/workspace`, `packages/coding`, `packages/adapters/src/coding` | Container/Bubblewrap isolation passes startup probes; zero breakout; ACP agents (Claude Code, Codex, Antigravity, FreeHand) work on sanitized copy with microdollar caps | `scripts/break-out.py`, `packages/workspace/tests/workspace.spec.ts`, `packages/adapters/tests/acp.spec.ts` |
| **Browser Isolation** | `packages/browser`, `deploy/vps/browser` | Per-bot isolated Chromium profiles; secret redaction; action revalidation before click; seamless owner Take over surviving restart | `scripts/check-browser/check.mjs google-chrome` |
| **Native Egress Router** | `sidecars/egress` | Zero Go race conditions; per-bot scoped routes; strict fail-closed on proxy or router outage; no UDP/QUIC leak | `go vet ./... && go test -race ./...` (in `sidecars/egress`), `scripts/check-way-out.mjs` |
| **Web, Voice & Native Apps** | `packages/web`, `packages/voice`, `packages/computer`, `apps/desktop`, `apps/android` | Zero untranslated ZH strings on covered views; interruptible voice & approved screen sharing (web/desktop/Android); desktop Take over & double-Escape stop; hybrid APK verified on Android 10/13/16/17 | `packages/web/tests/realtime-lifecycle.spec.ts`, `.github/workflows/screens.yml`, `.github/workflows/desktop.yml`, `.github/workflows/android.yml`, `scripts/test-android-signing-keys.sh` |
| **VPS Deploy & Operations** | `deploy/vps`, `install.sh` | Rootless Podman installs, reboots, updates, and uninstalls cleanly across Ubuntu 24.04/26.04 and Debian 12/13 (incl. Netavark < 1.9 bridge MAC pinning) | `scripts/check-one-line/test-podman.py`, `scripts/check-one-line/test-uninstall.py`, `scripts/check-server.mjs`, `scripts/check-service.mjs`, `.github/workflows/ci.yml` (`one-line` matrix) |

## 5. Scoring Integrity Rules

- **Preserve full original denominators:** never drop failed rows, merge passes
  from separate runs, or treat a 4-case sample (`--neon --sample`) as a passing
  suite.
- **Keep separate metrics separate:** never pool local recovery fixtures with
  live provider tests, or pool Sent-verified recoveries with generic ambiguous
  SMTP timeouts.
- **Require transport receipts:** pass `--require-receipts` on every new T3
  gate; partial or mixed traces fail.
- **Keep live trial outputs private:** write each experiment to a fresh private
  path outside git, and never commit raw prompts, credentials, or screenshots
  containing setup links.

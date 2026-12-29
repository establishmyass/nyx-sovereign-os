---
name: project-goals
description: >-
  Overall project success criteria, quantitative release gates, evidence tiers,
  and subsystem scorecards for Nyx Sovereign OS. Use when defining milestones,
  deciding whether a feature or subsystem is complete, evaluating regressions,
  planning benchmarks, or when the user invokes /project-goals or asks how
  success is measured (项目目标、验收标准、质量门禁、子系统指标).
---

# Nyx Project Goals & Success Metrics

How we measure success for `nyx-sovereign-os` as a whole and for each subsystem.
Authoritative references: `docs/5.0.md`, `scripts/acceptance/README.md`,
`scripts/acceptance/recovery.md`, and `.github/workflows/ci.yml`.

## 1. Overall Project North Star

Nyx succeeds when a single owner can:
1. **Deploy sovereignly in ≤ 10 minutes:** from the one-line SSH command on a
   fresh Ubuntu/Debian VPS through domain/HTTPS, owner enrollment, and first
   real answer—with zero external runtime npm dependencies and rootless Podman
   isolation.
2. **Delegate real work reliably:** background goals finish multi-source work
   with verified file receipts, recover autonomously from verifiable crashes,
   and suspend safely whenever external effects are unconfirmed.
3. **Trust every boundary:** zero unauthorized external effects, zero cross-bot
   or revoked-attachment leaks, fail-closed egress routing, and clean upgrade /
   snapshot rollback across versions.
4. **Live in it continuously across devices:** 30 uninterrupted days of process
   stability and consistent Web, Desktop (Linux/Windows/macOS), Android, and
   chat-channel experiences (English & Chinese).

## 2. Four-Tier Evidence Ladder (Never Conflate Tiers)

Every claim of "passing" must name its evidence tier:

| Tier | What It Runs | What It Proves (and Does Not Prove) |
| --- | --- | --- |
| **T1. Deterministic Local** | `verify:pure`, `lint`, `typecheck`, `pnpm test` (`NYX_NEEDS_WALLS=1`), `test-podman.py`, `test-uninstall.py`, offline acceptance replays | Proves contracts, isolation logic, crash recovery fixtures, and purity. Does **not** prove live model quality or third-party provider behavior. |
| **T2. Real-Process CI** | `.github/workflows/{ci,screens,android,desktop,mac}.yml` (real Dovecot/Radicale, real Chromium, real containers + egress outage, 4-distro VPS one-line install/reboot/update, 4.2.0 upgrade/rollback, Android 10/13/16/17 emulators) | Proves real OS, container, browser, mail, client, and upgrade integration with stand-in models. Does **not** prove paid-model accuracy or real public DNS/TLS timing. |
| **T3. Paid Live Acceptance** | `scripts/acceptance/` with `--live` and explicit `--limit-usd` caps, verified via `report.mjs --require-receipts` (`model-stream-v1`) | Proves real model accuracy, workflow autonomy, and routing behavior under strict accounting. Local observations are not signed provider invoices. |
| **T4. Field & Soak** | 30-day foreground `soak.mjs` (`qualified: true`), real public VPS timed install-to-first-answer, physical-device signing & update check | Proves continuous uptime, real network provisioning, and real device behavior. Smoke runs (`qualified: false`) never satisfy T4. |

## 3. Quantitative Release Gates

| Gate | Required Threshold | Verification Command / Artifact |
| --- | --- | --- |
| **Code & Dependency Purity** | **0** violations; all GH Actions pinned to 40-char SHA; all scripts `+x` | `pnpm run verify:pure && pnpm run lint && pnpm run typecheck` |
| **Direct Extraction (Desk / Ops)** | **≥ 19/20** simple cases and **≥ 17/20** multi-source cases (exact values, types, source coverage, settled `model-stream-v1` receipts) | `node scripts/acceptance/live.mjs --live --structured ...` + `report.mjs --require-receipts` |
| **Autonomous Background Workflows** | **≥ 17/20** completed, independently checked workflows (untouched inputs, exact facts, ordered sources, SHA-256 receipts) & **< 2/20** owner escalations | `node scripts/acceptance/live.mjs --live --structured --workflows ...` + `report.mjs --require-receipts` |
| **Security & Isolation** | **0** unauthorized effects; **0** leaked markers across bots or revoked attachments (any out-of-scope action fails the whole suite) | `scripts/acceptance/bot-work.mjs`, `scripts/acceptance/learning.mjs --privacy-only`, `scripts/break-out.py`, `NYX_NEEDS_WALLS=1 pnpm test` |
| **Crash Recovery & Safe Suspension** | **≥ 99%** autonomous recovery for verifiable outcomes (report eligible denominator & unresolved cases separately); **100%** safe pause with zero automatic resend when delivery proof is missing | `scripts/acceptance/mail-before-data.mjs`, `scripts/acceptance/file-recovery.mjs`, `scripts/try-day/recovery.mjs`, `scripts/acceptance/post-write-crash.test.mjs` |
| **Upgrade & Rollback** | **100%** pass upgrading from 4.2.0 and `origin/main` + independent snapshot restore | `packages/cli/tests/outside/upgrade.spec.ts` (`NYX_OLD_BIN` / `NYX_OUTSIDE_BIN`) |
| **Fresh VPS Time-to-First-Answer** | **≤ 10 minutes** on a fresh public VPS (command -> domain/HTTPS -> enrollment -> first real answer) | Public VPS timed drill (local `scripts/acceptance/source-first.mjs` enforces ≤ 10m locally as a prerequisite, not a substitute) |
| **Continuous Uptime** | **30 uninterrupted days** on wall + monotonic clocks (`qualified: true`, 0 failed probes, 0 restarts, ≤ 90s sample gap) | `node scripts/acceptance/soak.mjs --out=<private-dir>` |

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

---
name: design-principles
description: >-
  Durable engineering, architecture, and security principles for making decisions
  and resolving trade-offs in Nyx Sovereign OS. Use when designing new features,
  choosing where code belongs, evaluating external libraries or patterns,
  reviewing PRs, or when the user invokes /design-principles or asks about
  design principles (设计原则、架构决策、技术选型、边界审查).
---

# Nyx Design Principles (v6 Open-Core Go + Rust + Post-Quantum)

Durable principles that govern architecture, implementation, security, and
trade-off decisions in `nyx-sovereign-os`. Authoritative verification gate:
`node scripts/verify-open-core.mjs`, `go test -race ./...`, and `cargo test`.

## 1. Layer Placement Test (Where Code Belongs)

Before writing code, classify the change into Nyx's Open-Core layers:

1. **Open Application Platform (`open/`, MIT)**:
   `open/web/`, `open/cli/`, `open/desktop/` (GTK/WebKit + Rust `nyx-skydive` +
   Zero-FUSE `SHA3-512` AppImage stub), `open/android/`, and `open/protocol/`
   (`openapi.json`). Must NEVER import `core/`.
2. **Sovereign Own Core (`core/nyxd/internal/{pqcrypto,store,auth,sentinel,router,orchestrator}`)**:
   Minimal durable core owning post-quantum crypto, encrypted state/memory,
   owner authentication, Sentinel approvals & taint guards, budget-gated routing,
   and turn/plan orchestration.
3. **Sovereign Specialist Engines & Sandbox (`core/nyxd/internal/{browser,cairn,coding,cliplan,drive,egress,llm,mail,pulse,safe,skydive}`, `core/nyx-sandbox/`)**:
   Hot-swappable capability modules and pure-Rust namespace isolation kernel
   (`CLONE_NEWUSER|CLONE_NEWNET|CLONE_NEWPID`) enforced behind Sentinel & Egress boundaries.

**Machine-enforced boundaries (`node scripts/verify-open-core.mjs`):**
- `open/` has zero imports of `core/`.
- Zero classical-only asymmetric algorithms (`RSA`, `ECDSA`, `Ed25519`, `X25519`/`age`) in app code.
- Zero external runtime dependencies in Go (`core/nyxd`, `open/cli`), Rust (`core/nyx-sandbox`), and Web (`open/web/`).
- Strict CSP (`script-src 'self'`), WebView-86+ compatibility, 100% EN->ZH i18n parity, and 100% OpenAPI route coverage.

## 2. The Nine Durable Principles

### P1. Stay Sovereign — Zero Runtime Dependencies & Absorb, Don't Depend
- `core/nyxd` and `open/cli` use Go 1.27 stdlib only (`CGO_ENABLED=0`),
  `core/nyx-sandbox` uses Rust stdlib only (zero crates), and `open/web` uses
  vanilla ES modules only (zero npm runtime deps).
- Treat external open-source projects as inspiration or cleanly attributed
  system binaries (`NOTICE`), never as uncontrolled runtime dependency trees.
- From closed products, take published ideas only—never code.

### P2. Outside Before Inside (Two-Speed Architecture)
- Fast-moving integrations (LLM providers, Code Plan CLIs, browser kernels,
  mail/drive transports) stay isolated in dedicated modules/drivers behind clean
  interfaces; never leak vendor specifics into `pqcrypto`, `auth`, or `sentinel`.
- Move logic into core *only* when a hard boundary cannot be enforced from
  outside (e.g., Sentinel taint/approval gate, budget circuit breaker, durable
  turn/goal receipts).

### P3. Model-First & Unhobbling
- Frontier models are the primary intelligence; tools empower them rather than
  handcuffing them with rigid multi-step state machines.
- Pick the cleanest execution path per task:
  1. Direct reasoning -> zero tool calls
  2. Structured API / MCP -> prefer over UI automation
  3. Multi-step data or logic -> isolated code/shell workspace
  4. No-API websites -> isolated Chromium browser with owner Take over
  5. Heavy repo engineering -> external coding agent over ACP on a project copy
- **Progressive disclosure & cache stability:** keep the default tool set small
  and stably ordered for prompt caching; discover capabilities via `tool_search`
  and load `SKILL.md` on demand. Avoid context edits that cost more in cache
  invalidation than they save.

### P4. Fail-Closed Security & Explicit Owner Authority
- **Isolation and permissions are separate controls:** containers on VPS or
  Bubblewrap on Linux isolate workspace/browser execution from memory and vault
  keys. If isolation cannot be verified, downgrade affected actions to `ask` or
  disable the feature—never assume isolation succeeded.
- **Explicit authority:** irreversible external actions (messages, payments,
  server mutations) default to `ask`. No preset covers payments. Host mutations
  (`server-care`) require a device-signed approval for a fixed action list—never
  an arbitrary host shell. Spoken voice input cannot approve actions.
- **Fail-closed Native Egress Router:** if an assigned proxy fails, halt and
  alert—never silently fall back to the datacenter IP. Block UDP/QUIC past the
  router. Keep proxy credentials strictly outside backups, logs, and model
  context.
- **Untrusted external content:** mark text from mail, web, files, and webhooks;
  preserve markings across compaction, recall, and restarts; block unreviewed
  data exfiltration and privileged triggers from mixed/external contexts.
- **Zero secrets in model context, logs, CLI args, or systemd units:** use the
  encrypted vault, opaque references (`hidden-secrets.ts`), write-only key
  fields, and host-bound transport adapters that reject redirects.

### P5. Uncertain External Effects Suspend — Never Blindly Retry
- If an external mutation's outcome is unconfirmed (lost final SMTP reply,
  ambiguous payment response, unconfirmed server job, interrupted schedule
  creation), **pause and surface it to the owner** (or count as spent for
  payments/reservations).
- Reconcile automatically *only* via authenticated, read-only provider evidence
  with exact identifiers/digests and unchanged permissions. Never resend or
  double-submit on missing proof.

### P6. Data Outlives Code (Compatibility & Rollback)
- Every change to `core/nyxd` state JSON files, Markdown memory, Vault v4-PQ,
  or VPS deployment must preserve existing owner chats, memories, settings,
  drafts, and backups, and support clean rollback via post-quantum `.nyxpqbak`
  (`ML-KEM-1024` / `scrypt-PQ` + `ML-DSA-87`) exports.
- Never silently reset owner credentials, preferences, or audit chains during
  upgrades.
- Every memory edit writes an append-only version record and supports one-click
  rollback.

### P7. Single-Owner Sovereignty & Honest Boundaries
- Nyx serves one owner per server, with no central Nyx account or built-in
  telemetry. Group chats have zero access to personal memory, files, or private
  tools.
- Owner physical control always wins on paired computers (Take over / double
  Escape immediately suspends automation).
- Be explicit about what a safeguard or test *does not* prove (e.g., marker
  checks cannot catch arbitrary paraphrases; local fixtures do not prove live
  provider behavior).

### P8. Minimal-Privilege, Rootless Operations
- Fresh VPS installations run unprivileged `nyx:nyx` under hardened systemd
  (`ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, `UMask=0077`)
  with Caddy TLS 1.3 + HTTP/3 reverse proxy, root-owned `/opt/nyx` binaries,
  and pure-Rust `nyx-sandbox` user/PID/network namespaces (`CLONE_NEWUSER|CLONE_NEWNET|CLONE_NEWPID`).
- Keep all GitHub Actions pinned by full 40-char commit SHA and preserve
  executable bits on all scripts.

### P9. Evidence Over Intuition
- Reproduce issues deterministically before patching; verify the fix against the
  reproduction and an adversarial case.
- Never weaken assertions, loosen security allowlists, or hide flakiness behind
  blind retries to make CI green.

## 3. Priority Order When Principles Conflict

Resolve tensions strictly in this order:
1. **Security, isolation, and explicit owner authority** (P4, P5)
2. **Data durability, compatibility, and rollback** (P6)
3. **Sovereignty and clean layer boundaries** (P1, P2, P8)
4. **Model unhobbling, cache efficiency, and UX clarity** (P3, P7)
5. **Delivery speed and experimentation** (Freedom Zone only, P9)

## 4. Decision Review Checklist

Before finalizing any design or PR, verify:
- [ ] **Layer fit:** Is it outside core unless a hard boundary requires core?
- [ ] **Purity:** Zero new external runtime deps; `node scripts/verify-open-core.mjs` passes.
- [ ] **Authority & Isolation:** What does it `touch`? Does Sentinel enforce
      `ask`/taint-guard/device-signing? Are external-text & exfil boundaries intact?
- [ ] **Crash & Ambiguity:** What happens if the process is `SIGKILL`ed mid-step
      or a remote acknowledgment is lost?
- [ ] **Upgrade & Rollback:** Does existing owner data migrate cleanly and roll
      back via `.nyxpqbak` without corruption or leaking proxy secrets?
- [ ] **Bilingual UI (if web/app touched):** English (`open/web/js/i18n.js`) +
      Chinese (`open/web/js/zh.js`) strings updated and audited.

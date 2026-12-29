---
name: design-principles
description: >-
  Durable engineering, architecture, and security principles for making decisions
  and resolving trade-offs in Nyx Sovereign OS. Use when designing new features,
  choosing where code belongs, evaluating external libraries or patterns,
  reviewing PRs, or when the user invokes /design-principles or asks about
  design principles (设计原则、架构决策、技术选型、边界审查).
---

# Nyx Design Principles

Durable principles that govern architecture, implementation, security, and
trade-off decisions in `nyx-sovereign-os`. Authoritative sources:
`CONSTITUTION.md`, `docs/architecture.md`, and `scripts/verify-pure-nyx.mjs`.

## 1. Layer Placement Test (Where Code Belongs)

Before writing code, classify the change into one of Nyx's three layers:

1. **Own Core** (`packages/kernel`, `agent`, `memory`, `router`, `sentinel`):
   Strictly minimal. Owns only five things: the turn, the conversation, memory,
   approvals with budgets, and time. Never knows capability implementations or
   vendors by name.
2. **Super Exoskeleton / Freedom Zone** (`packages/slots`, `packages/adapters`,
   `sidecars/`, plugins, MCP servers, skills):
   Hot-swappable capability slots for fast-moving verticals (`search`, `reader`,
   `mail-ways`, `coding-agents` via ACP, `voice`, `payments`, `computer`, plus
   isolated browser and egress router). High creative freedom as long as slot
   contracts, tests, and Sentinel boundaries pass.
3. **Personalization** (Bots, Markdown memory, `SKILL.md` learning loop, living
   face, voice, chat channels):
   One bot = one ongoing conversation across devices. Explicit audience
   isolation (`private:<bot>` vs `shared`). Transparent, versioned, rollbackable.

**Machine-enforced boundaries (`pnpm run verify:pure`):**
- Only `packages/cli` wires `@nyx-os/adapters` into slots.
- Files in `packages/adapters/src/` may import only `@nyx-os/kernel` and
  `@nyx-os/slots` (so any adapter can be removed independently).
- Only `packages/workspace` (plus the three allowlisted files in
  `scripts/verify-pure-nyx.mjs`) may use `child_process`.

## 2. The Nine Durable Principles

### P1. Stay Sovereign — Zero Runtime Dependencies & Absorb, Don't Depend
- Server packages under `packages/*` use Node 24 built-ins and `@nyx-os/*` only
  (zero external runtime npm dependencies; Go stdlib only for `sidecars/egress`;
  Electron stays strictly inside `apps/desktop`).
- Treat external open-source projects (including `yetone/alma`) as inspiration,
  never as an upstream to rebase on.
- Absorb an external piece only if it is small, single-purpose, MIT/compatible,
  comes with tests, and pulls in nothing large. Adapt it to Nyx's contracts,
  add the `Parts adapted from ...` file header, and record it in `NOTICE`.
- From closed products, take published ideas only—never code.

### P2. Outside Before Inside (Two-Speed Architecture)
- Fast-moving integrations change monthly. Define a thin, stable contract in
  `packages/slots` and implement it as an adapter, MCP server, plugin, or
  sidecar.
- Move logic into core *only* when a hard boundary cannot be enforced from
  outside (e.g., Sentinel gate, budget circuit breaker, durable turn/goal
  receipts).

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
- Every change to core state, SQLite schemas, Markdown memory, vault format, or
  VPS deployment must preserve existing owner chats, memories, settings, drafts,
  and backups, and support clean rollback (`age` maintenance snapshots and
  `.nyxbak` exports).
- Never silently reassign legacy bot ownership, shared audiences, or model
  fallback choices during upgrades.
- Every memory, rule, and `SKILL.md` edit writes an append-only version record
  and supports one-click rollback and 30-day recovery / permanent purge.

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
- Fresh VPS installations run rootless Podman under dedicated unprivileged
  `nyx-podman`, with systemd socket activation (`nyx-web.socket` -> Caddy) and
  root-owned `/opt/nyx` and `.env` (parsed safely, never sourced as shell code).
- When diagnosing OS or runtime issues, fix the root cause within the minimal
  privilege boundary rather than relaxing security (e.g., pin Netavark < 1.9
  bridge MACs unprivileged instead of reverting to rootful Docker).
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
- [ ] **Purity:** Zero new external runtime deps; `pnpm run verify:pure` passes.
- [ ] **Authority & Isolation:** What does it `touch`? Does Sentinel enforce
      `ask`/signing? Are bot, group-chat, and external-text boundaries intact?
- [ ] **Crash & Ambiguity:** What happens if the process is `SIGKILL`ed mid-step
      or a remote acknowledgment is lost?
- [ ] **Upgrade & Rollback:** Does existing owner data migrate cleanly and roll
      back without corruption?
- [ ] **Bilingual UI (if web/app touched):** English + `packages/web/app/js/zh.js`
      strings updated and audited.

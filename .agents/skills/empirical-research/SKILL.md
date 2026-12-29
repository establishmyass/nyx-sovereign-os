---
name: empirical-research
description: >-
  Empirical research protocol to evaluate new feature requests, architectural
  ideas, external tools, models, optimizations, or root-cause hypotheses against
  Nyx's design principles, project goals, existing skills, and reproducible
  evidence. Use before committing to non-trivial designs, dependencies,
  refactors, or bug fixes, or when the user invokes /empirical-research or asks
  to research, evaluate, or validate an idea (实证调研、需求评估、方案论证、可行性验证).
---

# Empirical Research Protocol

Evaluate new asks, design ideas, external tools, and bug hypotheses against
Nyx's durable principles, measurable project goals, and **reproducible
empirical checks**—never intuition, marketing copy, or unverified assumptions.

## Prerequisites

Load both companion skills before starting:
- `design-principles` (for layer placement, invariants, and conflict priority)
- `project-goals` (for quantitative gates, evidence tiers, and subsystem checks)

Also check whether any other workspace or built-in skill applies to the domain
(e.g., `github`, `env-setup`, `agy-customizations`).

## Step-by-Step Protocol

### Step 1: Frame the Ask as Falsifiable Hypotheses
1. Restate the ask in one concrete sentence: **who benefits, what changes, and
   which subsystem(s) it touches**.
2. Turn vague assumptions into 2–4 **falsifiable hypotheses**:
   - *Capability / feasibility:* "Provider X supports ACP over stdio without
     adding runtime npm dependencies."
   - *Impact:* "Optimization Y reduces full-price re-processed tokens on
     `packages/cli/tests/long-job.spec.ts` without hurting accuracy."
   - *Root cause:* "Failure Z reproduces deterministically under condition C and
     disappears once fix F is applied."

### Step 2: Check Against `design-principles` and `project-goals`
Run every hypothesis through both lenses before writing production code:
1. **Layer & Sovereignty check (`design-principles` P1, P2, P8):**
   - Can it live in `packages/adapters`, `sidecars/`, MCP, or a `SKILL.md`
     instead of core (`kernel`, `agent`, `memory`, `router`, `sentinel`)?
   - Does it preserve zero external runtime npm deps (`verify:pure`) and
     rootless minimal privilege?
2. **Security & Crash-Safety check (`design-principles` P4, P5, P6):**
   - What does it `touch` (external text, private data, other people, money,
     devices, persistent state)?
   - What happens on `SIGKILL` mid-operation, lost remote acknowledgment, proxy
     outage, or untrusted input?
   - Does it preserve existing owner data and clean rollback?
3. **Goal & Metric check (`project-goals`):**
   - Which North Star outcome or subsystem scorecard metric improves?
   - Which guardrails could regress (e.g., prompt cache hit rate, approval
     friction, escalation rate, VPS install time, memory/CPU footprint)?
4. If the ask directly violates a Priority-1 or Priority-2 invariant, **do not
   build it as requested**—propose a compliant redesign or recommend rejection.

### Step 3: Ground-Truth Codebase & Primary-Source Audit
Never reason from memory about how Nyx or an external tool behaves:
1. **Inspect Nyx first:** read the relevant `packages/*/src`, `packages/slots`,
   `deploy/vps/`, tests, and `git log` to check for existing contracts, partial
   implementations, or past attempts and why they were written that way.
2. **Inspect external primary sources directly:** for external projects,
   protocols, or models, verify from primary docs, specs, or source code:
   - License compatibility (MIT/Apache/BSD vs restrictive/closed)
   - Wire protocol, auth model, proxy/redirect behavior, and version pinning
   - Known OS/runtime quirks (e.g., distro package versions in CI matrix)

### Step 4: Run the Cheapest Honest Empirical Check
Design and execute the smallest experiment that can genuinely **falsify** your
hypotheses. Choose the appropriate evidence tier (`project-goals` §2):

- **Static / Contract check (T1):** trace actual imports and call paths; run
  `pnpm run verify:pure`, targeted `vitest` / `node --test` / `python3 -I`
  tests, or a throwaway prototype script in a temporary directory.
- **Runtime / Bug reproduction (T1–T2):** reproduce the exact failure on the
  target runtime (e.g., target distro container, real Chromium, Dovecot/Radicale,
  `SIGKILL` harness, proxy-down harness). Verify:
  1. Failure reproduces reliably **before** the change.
  2. Failure disappears **after** the change, including under an adversarial
     stress probe.
- **Agent / Routing / Prompt / Model experiment (T1 -> T3):**
  1. Always run scripted/offline baselines first (`packages/cli/tests/long-job.spec.ts`,
     `scripts/acceptance/routing-pair.mjs`, `scripts/acceptance/learning.mjs`,
     `scripts/acceptance/bot-work.mjs`).
  2. Only spend paid `--live` budget after scripted checks pass and the user
     approves spend (or within explicit study caps). Keep the full original
     manifest denominator, write to a new private output file, and score with
     `scripts/acceptance/report.mjs --require-receipts`.
- **Capture raw evidence:** exact commands, commit SHA, OS/runtime versions,
  pass/fail counts, latency/cost numbers, and every unexpected behavior.

### Step 5: Audit Boundaries & Limitations Honestly
Explicitly separate:
- **Proven by this check:** exact conditions tested and observed results.
- **Not proven by this check:** gaps that still require higher-tier evidence
  (e.g., loopback fixture != live Gmail; local container != fresh public VPS
  with DNS/TLS; 4-case sample != 20-case gate; Linux X11 != GNOME Wayland/macOS).
- **Hidden costs:** maintenance burden, prompt-token / cache-invalidation tax,
  upgrade migration complexity, or CI runner time.

### Step 6: Deliver a Concise Decision Memo

Conclude every research task with this structured summary:

```markdown
## Research Verdict: <Adopt | Adopt with Redesign | Run Experiment First | Defer | Reject>

- **Ask & Target Subsystem:** <1 sentence + package/path>
- **Design Principles Fit:** <Pass / Tension / Violation with P1–P9 references>
- **Project Goals Impact:** <Target metric(s) improved & guardrail(s) watched>
- **Empirical Evidence (Tier T1/T2/T3/T4):**
  - Sources & code checked: <files, commits, primary docs>
  - Experiment run: `<exact command or reproduction>`
  - Observed result: <concrete numbers / pass-fail / behavior>
- **What This Does NOT Prove:** <explicit scope limits>
- **Recommended Next Step & Exit Gate:**
  - Placement: <exact layer / package / slot>
  - Definition of done: <exact tests + quantitative thresholds>
```

## Anti-Patterns to Refuse

- **Speculation as fact:** claiming a package, flag, kernel feature, or API
  "should work" without inspecting the code or running a probe.
- **Core bloat by default:** patching `packages/agent` or `packages/kernel`
  before checking whether a slot adapter, MCP server, sidecar, or `SKILL.md`
  suffices.
- **Cherry-picked evidence:** dropping failed trials, pooling passes across
  separate runs, or treating a smoke test as a release gate.
- **Unscoped dependency creep:** recommending npm packages or rootful workarounds
  that violate `verify:pure` or minimal-privilege boundaries.

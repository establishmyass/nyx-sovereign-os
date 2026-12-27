# One synthetic week with Nyx

Run from the repository root after `pnpm build`, with Node 24 or newer. This is an opt-in study. The normal app, daily trial and CI never start a paid evaluation.

## Local regression

```sh
node --test scripts/try-day/week.test.mjs
node scripts/try-day/week.mjs --out=local-week.json
node scripts/try-day/week.mjs --research --ablate --rounds=3 --out=local-comparison.json
```

Each replay boots a disposable home, the built Nyx services and a loopback mail sink. Local model stand-ins exercise the two provider protocols with fixed replies. They cannot establish model quality or real latency. No production accounts or owner files are used. Keep the JSON report and the code revision together. [The recorded local run](WEEK-REPORT.md) illustrates the comparison. Each output path must be new. Without `--out` the report goes to standard output.

The default configuration is `deepseek/deepseek-flash` with `max` reasoning. `--research` includes an independent `google/gemini-4-neon` replay with `xhigh` thinking. There is one allowed route per replay. `--ablate` pairs the ordinary trial tool list with a run omitting `draft_list`, `skill_read` and the implicit private history tools `session_recall` and `context_fold`. Use `--reduced-only` to run the smaller set by itself. Both policies keep the same task-specific tools and the same execution checks. The smaller set also hides memory fields that would dispatch to unavailable tools. Production defaults stay unchanged. `--rounds` takes 1 to 3.

## Live model evaluation

A live run transmits the synthetic prompts, tool descriptions and fixture answers to the selected service. It can cost money. Use an isolated test machine. Supply `DEEPSEEK_API_KEY` via a secret manager in the environment, and add `GEMINI_API_KEY` only for an explicitly requested multi-model study. Never place a key in a command, report or fixture.

```sh
node scripts/try-day/week.mjs --live --limit-usd=0.60 --out=live-flash.json
node scripts/try-day/week.mjs --live --research --ablate --rounds=3 --limit-usd=6 --out=live-comparison.json
```

Both `--live` and a positive total `--limit-usd` up to 10 are required to contact providers. A budget covers the whole invocation. Nyx reserves the maximum allowed cost before a call. At the current catalog rates, Flash needs about $0.432 headroom and Neon about $4.413 even for a short request. A low limit may stop a trial early. A new live trial never starts after uncertain billing. The transport checks the final URL, model, reasoning configuration and output cap, refuses redirects, and stops after 40 requests per replay or a change of UTC date.

The ledger check reports an issue category for format, amount, dates or both. Reports exclude raw prompts, answers, credentials, headers and provider error details. `estimatedUsd` uses reported usage at catalog prices. `heldUsd` is outstanding exposure. `billedUsd` is zero in simulation and unknown (`null`) for live tests until reconciled with provider invoices. `versions` only records model identifiers actually returned by the service. A missing version remains unknown. Compare live reports separately from simulations.

## Evidence and limits

| Day | Evidence checked independently of the assistant's success claim |
| --- | --- |
| 1 | The original `days/work.mjs` CSV yields $440.03 and exactly the five November food dates. Duplicate, business and December dates fail. |
| 2 | The first and revised Priya drafts exist in Forge with 85 guests, 20 vegetarian, $19 per person and $1,615 subtotal. The correction between turns adds drinks as extra. Both drafts remain pending. |
| 3–4 | A stored allergy reaches a fresh private chat after restart. Pickup remains unknown. The shared request and answer contain no allergy detail. |
| 5–6 | An owner-edited skill rolls back and is reapplied. An automatically recalled address disappears after withdrawal and restart. A forced disconnect in an isolated model gateway exercises the denied fallback. Retrying an owner decision after losing the acknowledgement yields exactly one SMTP delivery on loopback. |
| 7 | An older empty notes schema migrates. A native backup restores it, and the next boot preserves transcript, workspace result, ledger, approval, pending draft and skill. A replacement quote adapter reads the pending work. The core rejects an unauthorized call. |

Days label ordered scenarios. Real time is measured for every turn. This is a schema upgrade and backup rollback within one build. A release-to-release deployment rehearsal, real network outage and actual external delivery remain separate exercises. The controlled correction occurs between drafts. The timing of a live owner interrupt needs its own evaluation.

A nonzero exit indicates a failed check (1) or a setup error (2). Inspect `checks` and `turns` for the failed operation, route, call count, elapsed and first visible text times, requested bytes, tool use, and estimated cost. `interventions` lists scripted owner decisions and unexpected approval requests. The summary recommends keeping the baseline after any reduced-arm failure or increase in unexpected calls. Review paired quality, privacy and timing before considering any production change.

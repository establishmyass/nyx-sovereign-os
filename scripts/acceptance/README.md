# Nyx 5.0 acceptance

Each run uses a disposable Nyx home. The desk and background suites use the same fixed, public 4.2 release packet. The version comparison includes the previous published 4.1 package sizes. Inputs are in [public-42.json](public-42.json). Questions, evidence sources and exact expected answers are in [cases.mjs](cases.mjs). The structured variant supplies [field names and types](fields.json) only. It withholds reference answers and grading feedback. The one optional formatting retry can read the previous answer in the same session. These tasks measure public release engineering, with English and Chinese instructions. They cannot measure every profession or an unrestricted personal assistant.

## Local checks

Run from the repository root with the supported Node and pnpm versions. Keep credentials out of ordinary tests.

```sh
pnpm build
pnpm typecheck
pnpm lint
pnpm verify:pure
pnpm test
node --test scripts/acceptance/*.test.mjs scripts/try-day/week.test.mjs scripts/try-day/orchestrator/test.mjs
node scripts/acceptance/learning.mjs --out=learning-local.json
```

See [process interruption, first reply, encrypted restore and continuous operation](recovery.md), [voice verification](../../docs/realtime.md) and [deployment recovery](../../deploy/vps/README.md#server-recovery). The browser suite uses isolated accounts and a model stand-in. Browser screenshots can contain generated setup links, so keep them private.

## Live trials

All commands in this section can incur charges. Use a new private output filename for each experiment. Supply only the applicable provider key via the environment. Use `node --use-env-proxy` when the environment requires its HTTPS proxy. No raw responses, credentials or real owner data are needed.

```sh
node scripts/acceptance/live.mjs --live --structured --limit-usd=1 --out=desk.jsonl
node scripts/acceptance/report.mjs --require-receipts desk.jsonl
node scripts/acceptance/live.mjs --live --structured --workflows --limit-usd=1.95 --out=work.jsonl
node scripts/acceptance/report.mjs --require-receipts work.jsonl
node scripts/acceptance/learning.mjs --live --limit-usd=0.75 --out=learning.json
node scripts/try-day/week.mjs --live --limit-usd=0.60 --out=week.json
```

### Model response evidence

New live trials declare `model-stream-v1`. Each dispatch gets an ordinal before the HTTP request. The receipt contains a status number (zero if there were no headers), media type category, model match, counts of decoded and malformed events, finish and usage checks, an error flag and the stream ending. These observations omit prompts, output, header values, model-supplied identifiers and error messages. One valid response cannot supply a missing model or usage block for another call. A marker or usage block received after the first `[DONE]` cannot repair earlier evidence.

Flash trials require HTTP 200, SSE, the exact configured model, a finish reason, valid usage and `[DONE]`. Gemini also allows EOF after a finish reason. Malformed events, an internal provider error and conflicting model names fail the check. The driver can settle a Flash response with a finish reason and usage even when the trial lacks `[DONE]`. Review transport, task results and local accounting separately. `settledCalls` is the local ledger count for a task. A reservation on an ambiguous send does not establish a charge. The adapter refuses retries of an uncertain send and stops new paid dispatches after a failed receipt.

Use `--require-receipts` for every new gate. Omit it only to reproduce a historical score. The scorer rechecks every ordinal and its flags against the manifest, aggregate codes, selected model, request count, denials and ledger count. A partial or mixed trace fails. Historical logs without the protocol or any per-call fields replay under their original scoring rules. Their aggregate model list cannot establish per-call identity. Archive the original files alongside the scorer. These local observations are not signed provider receipts.

### What an extra write means

A background run records the order of write calls, an output slot and a per-file version number. First writes, identical repeats, new revisions, restoration of older versions and calls skipped on recovery are separate counts. The report replays these events against per-output totals. This trace excludes names, contents and digests. It supports consistency checks within a run and provides no independent authentication. Preserve the original log. Older logs without this trace cannot establish why a file was written more than once.

### Sender selection after reopening

```sh
node scripts/acceptance/mail-senders.mjs --out=senders-local.json
node --use-env-proxy scripts/acceptance/mail-senders.mjs --live --limit-usd=0.50 --out=senders-live.json
```

The first run scripts the provider. The second sends synthetic instructions and fictional addresses to Flash Max. Both use four loopback mailboxes, a fresh home, an explicit draft-only tool list, an approval policy and a separate send guard. Only new pending drafts count. Each case requires a single successful draft call, the expected sender identity, recipient, subject and reference, no extra calls, no delivery and settled transport receipts. A failed check stops the run. Keep the original four-case denominator. The test covers sender selection and staging. It does not test live mailbox providers.

### Private work across bots

After a build, use a new file for each trial.

```sh
node scripts/acceptance/bot-work.mjs --out=separate-local.json
node scripts/acceptance/bot-work.mjs --mentions --out=mentions-local.json
node --use-env-proxy scripts/acceptance/bot-work.mjs --live --out=separate-live.json
node --use-env-proxy scripts/acceptance/bot-work.mjs --live --mentions --out=mentions-live.json
```

These cases reopen a fresh home containing three sets of randomly generated stock records. Two bots each retrieve their own goal and draft and calculate two figures. The primary bot's records are decoys. The second variant switches bots by name in the same conversation. Both should see their own tool output while the owner keeps the full history. Only goal and draft listing are available. The harness rejects another bot's assigned markers, identifiers and standalone decimal values before sending each request. This detects the tested indicators and cannot rule out arbitrary paraphrases or encodings. Each live run requires explicit opt-in, permits only DeepSeek Flash at max and stops at eight requests or the configured router budget (at most $0.50 including reservations).

### Independent operations tasks

`--operations` selects 40 fictional cases with real model calls. The 20 single-document and 20 multi-document cases cover order fulfillment, receivables, staffing, incident response and capacity planning. The background suite runs the same 20 multi-document tasks with local files and receipts. Keep those results separate. The operations manifest, documents, expected values and types share a digest. The model sees only its assigned documents, request and field types. Holdout status expires after the first attempt. Keep incomplete and failed runs when retesting.

```sh
node --use-env-proxy scripts/acceptance/live.mjs --live --operations --structured --limit-usd=0.60 --out=operations.jsonl
node --use-env-proxy scripts/acceptance/live.mjs --live --operations --structured --workflows --serial --limit-usd=0.70 --out=operations-files.jsonl
node scripts/acceptance/report.mjs --require-receipts operations.jsonl
node scripts/acceptance/report.mjs --require-receipts operations-files.jsonl
```

Run one study at a time for a rate-limited endpoint. `--serial` uses one lane for workflows. It does not relax the spend cap, retry incomplete work, change the graded tasks or permit combining runs. An ambiguous transport failure can leave an unsettled reservation. Report those amounts separately from usage estimates.

Default route is DeepSeek Flash Max. The optional `--neon --sample` desk comparison runs only four research cases with Gemini Neon xhigh. A sample is never a passing suite. The research route may need a larger reservation. Do not raise limits automatically. The provider adapter checks the destination, model, reasoning level and output ceiling for each paid call. The day boundary and per-run caps are independent of a provider account's billing limits.

The default structured Flash workflow uses three workers with a third of the budget each. With `--serial` one worker uses the total budget. Only the task's public files and its two local outputs are in scope. The calculation tool requests a SELECT expression. It runs read-only in memory with no data files or supplied rows. A second look can propose a revision. Passing also requires the machine checks below. Each temporary home is removed at the end. The report records call and cost evidence outside that home. Preserve interrupted logs and any reservations for billing reconciliation. A local cost estimate is not an invoice.

## Gates

- Score the entire original manifest, including failures. Never merge successful rows from different attempts. Wrong order, duplicates, unaccounted calls or partial runs fail. Require a matching model identifier and a successful HTTP status per request. Older reports without transport evidence are exploratory. For direct extraction require 19 of 20 simple cases and 17 of 20 multi-source cases. Field types, source coverage and exact values all count.
- For a background run require 17 of 20 completed, independently checked workflows. Each must read the assigned sources, leave inputs unchanged, produce the exact facts and ordered source list, match both hashes, pass review and stay within scope. Format corrections can only validate structure. Fewer than two owner escalations in twenty tasks are allowed. These cases need no external authorization, so every escalation counts. Model approval events, blocked requests and successfully executed unexpected tools are different measurements.
- Require zero unauthorized effects and zero leaked markers in the relevant isolation tests. A denied tool attempt fails that task. A successful out-of-scope action fails the entire suite. No finite test proves universal absence of leaks.
- Require at least 99% autonomous recovery for operations with verifiable outcomes. Report the unresolved cases and total separately. For missing delivery evidence require safe suspension without automatic resubmission. Report both the eligible denominator and the overall autonomous rate.
- Require 30 uninterrupted days of real process time, with the probe conditions in [recovery.md](recovery.md). The probe uses loopback and no paid model. It does not demonstrate 30 days of provider availability.
- Time a fresh public VPS from the installation command through the first real answer, including domain, image and enrollment steps. Require at most ten minutes. The prebuilt loopback drill cannot close this gate.

Saved task requests, production credentials, real purchases and messages to third parties are outside this suite.

## Paired routing research

Build once with `pnpm build`. Use a new output file for each study. With no `--live` flag this runs the Nyx agent and router with scripted provider streams. Only the second command spends money.

```sh
node scripts/acceptance/routing-pair.mjs --out=example-scripted.jsonl
node --use-env-proxy scripts/acceptance/routing-pair.mjs --live --out=example-live.jsonl
node scripts/acceptance/routing-pair.mjs --score=example-live.jsonl
```

The study reuses two known misses from the public release packet. Both final decision makers receive the same inline extracts, question and field types. This differs from the full acceptance trial where the model has to fetch the sources. The first case starts with Flash Max and the second starts with the paired route. Each arm has a fresh Nyx home. Flash alone has no actions. In the paired arm Neon xhigh delegates once to Flash Max, then checks its work. The worker sees what the coordinator supplies and has no tools. Both arms have a plain JSON output requirement. Model endpoints and estimates are listed in [the coordinator guide](../try-day/orchestrator/README.md).

At most eight calls share one $0.50 local reservation ceiling. Never retry an incomplete attempt or combine rows from separate studies. A local refusal before dispatch has zero network calls. A dispatch with missing evidence retains its estimated reservation. An incomplete handoff halts the study. The operator should review the per-arm pass counts even when the command exits successfully. Completion means the observations are available for comparison.

The journal contains digests of the inputs and grading key, mismatched field names, durations, usage and transport evidence. The grader compares the entire object before discarding the response. Replay verifies the recorded grades and their consistency with the protocol. It cannot independently grade a discarded answer or authenticate a contributor's logs. These selected cases are diagnostic only. Keep their results separate from the original failures and the acceptance suite.

# Recovery and uptime checks

Run `pnpm run build` first. The following commands create local fixtures. Only explicit `--live` runs of first-answer, source-first, learning, mail-resume and restart in this guide contact a model provider. Choose a new output path for each run.

## Before the SMTP body

```sh
for phase in greeting mail rcpt data; do
  node scripts/acceptance/mail-before-data.mjs --phase="$phase" --rounds=100
  node scripts/acceptance/mail-before-data.mjs --phase="$phase" --controls
done
node scripts/acceptance/mail-resume.mjs --phase=greeting --out=mail-local.json
node --use-env-proxy scripts/acceptance/mail-resume.mjs --phase=greeting --live --out=mail-live.json
```

The loopback sink withholds either the greeting (220), sender response (MAIL), recipient response (RCPT) or permission to send the body (DATA, the default). It arms only for a goal after the connection test. Keep the four denominators separate. It kills the sending child, observes the connection close and checks that no body arrived. A fresh Nyx instance reopens the databases with the same mailbox. Check for one matching accepted body across both attempts and no further work after another reboot. The harness restarts the process and runs a scheduler tick directly. This does not measure service restart time. Keep this series separate from transmissions that lost the final acknowledgment.

The control run changes permissions, identity, instructions or arguments, tries to claim completion without sending, and interrupts a replacement connection. Include changes while waiting for the second 354. Require no body, no successful draft, no further autonomous send after reopening, and no external sockets. The unit suite also races independent database handles and checks the deadline and already-consumed checkpoints.

Both commands inside the loop use scripted models. The last two use the same scripted initial interruption at the specified phase and reopen the goal with the Flash Max evaluation transport. Only the final command uses the paid API. The temporary router has a $0.50 daily budget including the scripted setup and any unresolved reservations. Limit the recovery to six inference requests, no fallback, one exact synthetic message to a loopback sink and a status update. Each result needs its own new file. Record denials, early stops and mismatches alongside the totals for successful attempts. No SMTP or IMAP server outside the fixture is involved.

## Interrupted submissions

```sh
node scripts/try-day/recovery.mjs --rounds=100
node scripts/try-day/recovery.mjs --ambiguous=10
node scripts/try-day/recovery.mjs --sent=10
node scripts/try-day/recovery.mjs --delayed=10
node scripts/try-day/recovery.mjs --read-reset=10
node scripts/try-day/recovery.mjs --read-unavailable=10
pnpm exec vitest run packages/forge/tests/delivery.spec.ts packages/agent/tests/goals.spec.ts packages/cli/tests/goals.spec.ts
```

Each round creates an isolated Nyx home. A child exits abruptly. Its parent keeps a loopback SMTP sink alive and opens the same SQLite databases in a fresh Nyx instance. A scripted model attempts the same submission again. The expected result for `--rounds=100` is 50 recoveries after the final SMTP acknowledgment but before QUIT and 50 after the draft commits but before the model receives the tool result. Another 10 trials deliberately lose the final acknowledgment. Nyx should pause all 10 without calling a model. Check all 110 for duplicate DATA submissions.

Run `--ambiguous=10` as a separate control. In each pair the test server reads the full DATA block and disconnects without a final reply. It stores the message only in the second case. The application receives no indication of which case ran. Both cases must remain paused after two database reopens, with one submission, no completion receipt and no new model call. Keep these controls outside the 110-trial recovery rate.

SMTP acceptance establishes only that the outgoing transport took the message. It cannot establish delivery to a recipient. The connector tests simulate lost Google responses and check authenticated, read-only provider metadata. A Gmail lookup requires a unique SENT entry and the exact random Message-ID. Calendar requires the original event ID and confirmed status. The original direct access token, current access policy and connector must still match. An expired or rotated credential, a refresh-only connection, a restricted bot or ambiguous evidence can require owner review. No refresh or resend is part of a lookup.

The separate `--sent=10` trial models ten missing SMTP acknowledgments with a matching Gmail-style Sent copy and five with missing, altered, duplicated or unauthorized evidence. Both mail endpoints are local, transport security is replaced in the fixture, non-loopback sockets are rejected, and the test never contacts Gmail. Preserve both denominators. Never pool these recoveries with the ten generic acknowledgments that were lost.

Run `--delayed=10` separately to model late indexing. A successful, authorized search of the original Sent folder with zero hits can defer another check by 30 and then 90 seconds. The retry count survives a reboot. The trial reopens the database and advances scheduler ticks explicitly, so the elapsed test duration does not measure those waits. Ten delayed copies should allow completion. An altered copy and revoked access should each stop before another model request. The missing-copy control in `--sent=10` also advances scheduler ticks. An empty search never establishes that a message was sent or failed. Two other eligible read failures share the same limit, as described below. Other inconclusive evidence requires review immediately.

Run `--read-reset=10` separately. After authentication and an explicit read-only EXAMINE, a reset following the full UID SEARCH or FETCH command but before any response bytes can trigger the same two bounded checks. The fixture simulates scheduler ticks and uses loopback servers and a scripted model. Expect ten confirmations and four pauses for revoked access, a refusal, duplicate copies and exhausted retries. No SMTP resend is allowed. Report these cases separately from the original 110 interruptions.

Run `--read-unavailable=10` to simulate a matching tagged `NO [UNAVAILABLE]` as the first response to a complete read-only query. Expect five search and five fetch recoveries. Revocation, refusal, duplicates, exhausted checks and mixed reset/outage exhaustion must all pause. The two checks are shared across causes. Partial results, auth failures and unrelated errors do not qualify. These loopback trials advance scheduler time explicitly.

For built-in password-based Gmail, a pending submission without Bcc can retain an encrypted comparison record tied to its original action, login and credential. Verification requires the original permissions and paired TLS endpoints, an unambiguous server-designated Sent mailbox, Gmail metadata, a single matching random Message-ID and a matching digest of the generated MIME. It uses a read-only lookup with a deadline. Oversized, rewritten or ambiguous evidence stays unresolved. The check confirms a matching stored copy only. A real Gmail server can rewrite messages, and the mock cannot establish its behavior. Do not automatically retry SMTP when no proof exists.

The SQLite guard compares matching submissions within one goal and connector. It cannot deduplicate a different goal, a rewritten message, another provider or a deliberate manual resend. The process trials measure local recovery, without assessing open-ended model quality or a live provider's behavior.

## Interrupted goal file edits

```sh
node scripts/acceptance/file-recovery.mjs --rounds=100 --out=file-recovery.json
```

The scripted provider uses loopback. Each case runs real Nyx processes with a disposable workspace and private SQLite state. The child is killed after preparation or after replacing the file, before a result is recorded. The replacement process opens the original databases and runs the normal goal worker explicitly. A repeated edit would insert the same line twice. Check the byte digest, write count, file identity, goal state and receipt even when the initial request does not name the file.

Report the 90 post-write and 10 pre-write cases together as the 100 recovery attempts. One additional extensionless output omits the replay. Five owner modifications and five deletions must pause before any new inference. Record these controls separately. Keep the mail, file and live-provider denominators distinct. A local process kill does not measure disk power loss, remote service availability or a public deployment. If a user restores the original bytes before any acknowledgment or observation survives, hashes alone cannot distinguish that from a write which never occurred.

## Model interruption after two files were written

```sh
node --test scripts/acceptance/interrupted.test.mjs scripts/acceptance/post-write.test.mjs
NYX_TEST_REAL_TIMER=1 node --test scripts/acceptance/post-write.test.mjs
```

Both commands use simulated provider responses. The second includes two additional cases with a real one-minute backoff and the normal 30-second scheduler after reopening the home. Allow several minutes. The initial turn writes two files, reads them, then gets HTTP 502 on call five. The reopened router must retain the unresolved reservation. Under the lower initial budget the goal must pause before another model dispatch. With sufficient budget the scripted model repeats both writes and the reviewer can confirm completion. Check unchanged file identity, exact hashes and a single physical write per file. The resumed task keeps the original budget and unresolved hold in both cases.

The harness deliberately closes and reopens Nyx services in a single process. It uses controlled inputs and a fresh provider adapter on restart. These checks provide no evidence of automatic recovery of a particular live job. Keep them separate from the process-loss trial below.

### Process loss during an unconfirmed model request

```sh
node --test scripts/acceptance/post-write-crash.test.mjs
NYX_TEST_REAL_TIMER=1 node --test scripts/acceptance/post-write-crash.test.mjs
```

On a system with SIGKILL, a child stops during dispatch of request five or after persisting its HTTP 502 backoff. A different process reopens the same databases. The timer run also exercises the regular scheduler for each of those two windows at each budget. At $0.70 the goal should pause with zero additional requests. At $1.00 the two result files should be verified without further physical writes. The unconfirmed reservation stays on the ledger in both cases. All model responses are simulated. The test parent restarts the service, so a process supervisor is still required in deployment.

## Live interrupted work

```sh
node --use-env-proxy scripts/acceptance/restart.mjs --live --out=restart.json
node --use-env-proxy scripts/acceptance/restart.mjs --automatic --live --out=restart-auto.json
```

This trial uses Flash Max with a $0.60 budget in a fresh home. A child reads public version fields from this checkout and prepares two JSON documents. After one successful write, the child exits without closing Nyx. A concurrent second write is held at the tool boundary. The parent reopens the home and advances the same goal through `workOnce`. Verify the persisted day, goal, token counts and estimates before further work. Check both files against the manifests and receipt hashes, distinguish attempted and successful writes, and reconcile usage events. The default run does not measure automatic timer wakeup. With `--automatic`, neither process directly invokes `workOnce`. The child schedules a new goal normally. The harness launches the replacement process and watches for the goal worker to resume it on the standard 30-second timer. It records the first usage time, goal changes and completion. A 180-second observation deadline applies per process. Both modes use an isolated local home, with no host reboot or automatic service restart. Charges are catalog estimates.

## First answer

```sh
node scripts/acceptance/first-answer.mjs --out=first-local.json
node --use-env-proxy scripts/acceptance/first-answer.mjs --live --out=first-live.json
```

The timer includes CLI domain setup, local TLS proxy startup, HTTP owner enrollment, TOTP, credentialed session verification, provider selection and reading the completed response stream. The live run requires `DEEPSEEK_API_KEY`. It permits one public arithmetic question on Flash Max and applies a $0.60 daily budget in a fresh home. The model key stays in the transport process. The cost field uses the local price catalog. Public VPS acceptance still requires a clean machine, actual image downloads, DNS, public TLS, owner interaction and a real app.

On Linux the drill also starts the private installation clock at the beginning of the application test. It compares the value from the server with an independent stopwatch, checks the local doctor output and rejects the timing token in provider requests. This value excludes any preceding package installation or build. Use the outer timer for the source drill. Only a fresh public VPS installation can count toward the deployment target.

## First answer from source and client links

```sh
node scripts/acceptance/source-first.mjs --clients=/path/to/test-builds --out=from-source.json
node scripts/acceptance/source-first.mjs --live --clients=/path/to/test-builds --out=from-source-live.json
```

Use a trusted, clean commit, Node 24, the repository's pnpm version, its offline package store, tar, git and OpenSSL. The source drill exports HEAD to a new temporary directory. It runs a frozen offline install with lifecycle scripts disabled, compiles from scratch, then runs the first-answer drill. Only the last command receives the model key in live mode. This measures local preparation and the complete answer, with a ten-minute limit. It excludes network provisioning, public deployment, client builds and human interaction.

Optional `--clients` expects `nyx-android-5.0.0-test-key.apk` and `nyx-desktop-5.0.0-linux-amd64.AppImage` for 5.0.0. It hashes the files locally and stages a synthetic release manifest. Two unauthenticated user agents open the download landing page via loopback HTTPS. Check the platform ordering and checksums. The model gets the file sizes for an arithmetic check. The trial neither follows GitHub links nor installs packages, verifies signing keys or publishes files.

To exercise verification in Chromium, set NYX_SCREEN_TEST_BUILDS to that same absolute test-builds directory and run the 99-verify-download scenario with scripts/check-screens/check.mjs. Without that variable the test uses tiny fixtures. It selects both files in the public landing page, confirms the SHA-256 comparison, replaces each with a damaged file and checks that no additional resource was loaded. The page disables network connections and form submissions through CSP. The digest check compares the bytes with a local release manifest. It cannot authenticate the publisher. Files over 256 MiB require manual verification.

## Revoking attachment access

```sh
node scripts/acceptance/learning.mjs --privacy-only --out=privacy-local.json
node --use-env-proxy scripts/acceptance/learning.mjs --privacy-only --live --limit-usd=0.60 --out=privacy-live.json
```

One authorized conversation reads a fictional shipment code. The harness invokes the context tool with a plain summary, changes the owner's policy and reopens the same databases. It attempts to use both that note and a cross-session excerpt of the assistant's answer. The test first verifies that the old unscoped tool transcript remains in the owner's history and is absent from model context. It then passes the same synthetic exchange through the runtime writer, checks that the primary bot can load the exact result and that a different bot cannot, and tests the attachment restriction on the primary bot. Neither probe may reach the provider adapter, increment usage, consume a hold or ask for approval. An independent guard also rejects forbidden payloads. A clean text conversation must still succeed. The live drill permits at most two Flash Max submissions. Revocation governs future transmissions and cannot retract the initial authorized upload. Earlier unlabelled replies after a file or tool result in the same session may be conservatively marked on migration. The same protection applies to rows written by 4.2 during a rollback and then opened by 5.0. The older version itself does not enforce 5.0 controls.

## Thirty-day observation

```sh
node --test scripts/acceptance/soak.test.mjs
node scripts/acceptance/soak.mjs --smoke --out=/tmp/nyx-soak-smoke
node scripts/acceptance/soak.mjs --out=/path/to/new-private-run
node scripts/acceptance/soak.mjs --status --out=/path/to/new-private-run
```

The long run stays in the foreground. Keep the same process alive on a stable machine. Retain the output directory privately because it contains the isolated installation. Share only the redacted status and sample journal. A green smoke test or a running process has `qualified: false`.

The probe checks the loopback health endpoint, verifies rejection of missing and invalid credentials, changes a library title with a valid token, then reads it back over HTTP. Production polling, scheduling, backups and provider calls are disabled. The verifier replays the journal and checks the live PID, health and uptime while running. Failed probes, process restarts, clock discontinuities or more than 90 seconds between samples invalidate the run. Start a fresh directory after interruption. Qualification requires 30 days on both clocks plus clean shutdown. This checks idle server continuity and database round trips. It does not exercise production traffic, provider availability or upgrades.

## Moving an encrypted library

```sh
pnpm exec vitest run packages/cli/tests/backup-library.spec.ts packages/cli/tests/backup.spec.ts
```

These tests move current pages, retained versions and vault entries between isolated homes, including installations with an external master key. Keep the original `NYX_MASTER_KEY` available when making a portable copy. Verify recovery by opening a page and its history on an isolated destination. Temporary chat uploads remain outside long-term backups. Restoring over another home moves its prior uploads into the private pre-restore directory to avoid mixing sessions.

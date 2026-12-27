# Orchestrator (Nyx Special Edition)

Research command for a single disposable Nyx home. The app's everyday model configuration stays unchanged. Run from the repository root after `pnpm run build`.

```sh
node scripts/try-day/orchestrator/test.mjs
```

This uses simulated streams. For the optional paid experiment set `GEMINI_API_KEY` for `generativelanguage.googleapis.com` and `DEEPSEEK_API_KEY` for `api.deepseek.com`. Use synthetic tasks. Both providers may receive parts of the input. The command prints the resulting answer and usage.

```sh
node scripts/try-day/orchestrator/orchestrator.mjs --research --demo
printf '%s' 'Check a fictional order of 12 lunches at $8 each' | node scripts/try-day/orchestrator/orchestrator.mjs --research --ask
```

Neon xhigh coordinates the work and verifies the result. Its only available action is synchronous delegation to Flash Max, which has no other tools. The demo permits one delegation in three calls. A custom task permits two in five calls. An unapproved model, route, effort, destination or retry stops the experiment.

The temporary router has a $5 daily ceiling to accommodate a full-window Neon reservation. The final transport separately rejects any request whose estimated cost plus prior reservations in this run exceeds $0.50. The estimate uses serialized bytes plus a margin and the capped output at the rates in `routes.mjs`. These limits apply per process. Provider pricing and billing rules determine the final bill.

For ordinary single-model experiments use the [week replay](../WEEK.md).

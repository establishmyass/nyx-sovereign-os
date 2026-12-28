# Synthetic week replay

## Nyx 4.2.0

We ran `node scripts/try-day/week.mjs --research --ablate --rounds=3` with local adapters on the 4.2.0 candidate. Each arm used three disposable data directories. Each run completed 28 checks across seven simulated days with nine owner turns, 13 simulated model requests and six scripted owner interventions. The 12 runs had zero unexpected calls, outstanding holds or provider charges.

| Simulated route | Tool set | Passing weeks | Median total request bytes | Reduction versus baseline |
| --- | --- | --- | --- | --- |
| DeepSeek Flash max | Baseline | 3/3 | 112,280 | — |
| DeepSeek Flash max | Reduced | 3/3 | 88,457 | 21.2% |
| Gemini 4 Neon xhigh | Baseline | 3/3 | 108,721 | — |
| Gemini 4 Neon xhigh | Reduced | 3/3 | 87,637 | 19.4% |

The [paired experiment](WEEK.md) removes four optional tools from a known workload. Fewer bytes crossed the model boundary in both simulations. The responses are scripted, so these results cannot establish real-model reliability, latency, token cost or the number of interruptions a person would experience. Keep the full production tool set available. A real comparison needs tasks that sometimes depend on the omitted operations and tests for recovery when a new tool becomes necessary.

## Nyx 4.1.0

**Local regression only.** The runs used loopback model, mail and calendar-free fixtures. No provider was charged. Live model trials are evaluated separately.

```sh
node scripts/try-day/week.mjs --research --ablate --rounds=3
```

All 12 disposable homes completed all 28 checks. Each week involved nine owner turns, 13 simulated model requests, six scripted owner interventions, and one approved delivery into a local SMTP sink. The ledger closed with zero outstanding holds. Both protocol configurations rejected the attempt to fail over to an unapproved route.

| Simulated route | Policy | Passing weeks | Unexpected calls | Median total request bytes | Median first visible text | Median week |
| --- | --- | --- | --- | --- | --- | --- |
| DeepSeek Flash max | Baseline | 3/3 | 0 | 113,708 | 36 ms | 1,756 ms |
| DeepSeek Flash max | Fewer tools | 3/3 | 0 | 89,885 | 36 ms | 1,441 ms |
| Gemini 4 Neon xhigh | Baseline | 3/3 | 0 | 110,149 | 35 ms | 1,450 ms |
| Gemini 4 Neon xhigh | Fewer tools | 3/3 | 0 | 89,065 | 38 ms | 1,670 ms |

The reduced arm omits `draft_list` and `skill_read` and uses the exact trial tool list, without implicitly adding session recall or context folding. Both protocols sent fewer bytes. Week latency moved in different directions. The stand-ins prescribe answers and simulate token counts differently, so their ledger estimates cannot rank costs or models. Keep the reduced policy experimental until repeated live comparisons establish consistent quality and cost.

The exercises include a notes schema migration, a backup restoration on the same build, a controlled adapter replacement and a retry after a dropped approval acknowledgement. See [the runbook](WEEK.md) for the checks, limits and live opt-in.

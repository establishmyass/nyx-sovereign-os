# Week replay on the Nyx 4.1.0 working tree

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

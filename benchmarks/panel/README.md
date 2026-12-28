# Solo versus panel benchmark

Runs the same four code-review tasks once as a single agent and once as a council panel, then compares
hits, false alarms, time, cost and spread.

| Fixture | Ground truth | Solo agent |
|---|---|---|
| `code-sql-injection` | code-reviewer | code-reviewer |
| `code-payment-refund` | code-reviewer | code-reviewer |
| `code-retry-handler` | code-reviewer | code-reviewer |
| `code-utils-clean` | harsh-critic (clean baseline) | harsh-critic |

## Commands

```bash
npm run bench:panel                          # prints the planned provider calls; calls nothing
npm run bench:panel -- --yes                 # the paid run
npm run bench:panel -- --yes --runs 1 --fixture code-utils-clean
npm run bench:panel -- --report <dir>        # recomputes the report from saved records; calls nothing
```

Options: `--runs N` (default 3), `--max-calls N` (default 110), `--fixture id[,id]`, `--out DIR`, `--yes`, `--report DIR`.

Without `--yes` the script prints the call count only. A plan above `--max-calls` is refused before the first call,
even with `--yes`. The default run plans 96 calls: 12 solo calls and 84 panel calls (7 per panel run:
3 advice, 3 critique, 1 chair). Chair fallbacks are not planned and are not counted.

## What runs

- Solo: `claude -p --output-format json --max-budget-usd 1 --no-session-persistence --append-system-prompt <agent prompt>`.
  The prompt is the task text followed by the code.
- Panel: `OMC_COUNCIL=1 omc council run <task> --context-file <fixture> --goal review --depth standard --members 3`,
  then `omc council wait`. The answer is `chair.txt` of the run directory.

The task text is the same in both modes. The panel receives the code as its context file and the solo call
receives it in the prompt, so the information is the same. The panel does not get the agent prompt; its seats use
the council's own goal and personas.

Scoring uses `scoreFixtureShared` and `matchFindingsShared` from `benchmarks/shared/scorer.ts`:

- hits: ground-truth findings matched;
- misses: ground-truth findings not matched;
- false alarms: parsed findings that match no ground-truth finding. On a clean fixture every finding is one;
- spread: for each fixture, the largest minus the smallest composite score over its completed runs, averaged over
  the fixtures;
- time: wall time of the call (for the panel: from `council run` to the end of `council wait`).

## Output

`--out` (default `benchmarks/panel/results/<timestamp>`) holds one directory per run:

```
<out>/solo/<fixture>/run-<n>/   meta.json, answer.txt, raw.json
<out>/panel/<fixture>/run-<n>/  meta.json, answer.txt, usage.jsonl, council-run.txt
<out>/report.json               recomputed report
<out>/report.md                 the same report as a table
```

`meta.json` holds the run's mode, fixture, outcome, time and cost. A run fails when claude exits non-zero or
returns an error, when `omc council run` or `wait` fails, when `chair.txt` is missing or empty, or when the answer
does not score. Failed runs are counted and listed, and they are left out of the scores.

`--report DIR` reads `meta.json` and `answer.txt` and recomputes the report with the current scorer. It calls no
provider.

## Cost

Solo cost is `total_cost_usd` from claude's JSON result. Panel cost is the sum of `cost_usd` in `usage.jsonl`.
When a provider's usage line has no cost, the panel cost reads `no data` and the reason names that provider.
The report's cost counts failed runs too: a failed run still spent its calls, so its reason shows in the table.
The council runner writes `cost_usd` only for claude calls; codex and gemini usage lines carry none. A panel run with a codex or gemini seat therefore reads `no data`, and so does the mode total, because one run without a cost makes the total `no data`.

## Known limits

- The solo call uses claude's default tool set; only the budget limits it.
- `code-retry-handler`'s ground truth is marked as a clean baseline with no findings, so every finding it gets is
  a false alarm.
- `results/` is not in `.gitignore` yet, unlike `benchmarks/harsh-critic/results/`.

---
name: benchmark-checklist
description: "Vet a measurement before running, reporting, or acting on it. Set claim and threshold. Check real work, production tuning, limiter, repeated runs, and physical limits. Give a one-run ballpark only on explicit request."
aliases: []
metadata:
  credits:
    benchmark-discipline: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Benchmark checklist

Use this for a measured performance claim or score, and for any choice that depends on it. Measurements must establish the claimed work, not merely produce a plausible number.

## Workflow

1. Before any runs, write the intended claim, expected noise, and decision threshold. Name the metric, unit, data scale, concurrency, and meaningful effect size. Read the measurement script. Identify what it times, counts, excludes, and consumes. A microbenchmark supports only its measured scope unless the user-facing path is measured too.
2. Verify correctness before trusting speed. Count errors, rejections, timeouts, retries, and non-success responses. Check output values are correct, not merely present. Prove the intended work happened inside the timed region with real counters or state, such as requests completed, rows written, or bytes read. Await promises, iterate lazy results, and consume outputs. Add missing error or work counts within scope, or mark the measurement inconclusive.
3. Run both sides with production builds, flags, versions, data, and tuning. Match realistic batching, transactions, pools, indexes, and warm or cold caches. Check host contention and core capacity with platform-appropriate process and load tools. Check the load generator too. If one side is untuned, tune and rerun before choosing. An untunable side cannot support an adoption winner, even if the claim is narrowed to today's defaults. Interleave unavoidable contention and disclose it.
4. Measure the limiter rather than guessing it. Use work counters and a profile that maps the hot path to source. Check CPU, contention, I/O wait, allocation, network, and generator saturation as relevant. Collect profiling in separate runs, never in the timing runs you report. Explain why the limiter allows the observed effect or why a change did not move it.
5. Warm up to the state the claim needs. Run each side at least five times, alternating A, B, A, B so drift and caches favor neither. Report the median and range. Compare the effect with observed noise and the predeclared threshold. A gap within variation is no measurable difference. A close decision needs the runner's statistics or an appropriate test, not the best single run.
6. Check physical limits and Amdahl's bound. Compare bytes per second with disk or network capacity and operation cost with available cores. If the changed part takes fraction f of total time, removing it caps speedup at 1 / (1 - f). Removing a 10% part permits about 11% speedup, not a doubling. Measure the end-to-end user path alongside a micro result and give that result's share of the whole. An impossible gain points to skipped work, caches, errors, or a bug.
7. Report faster, slower, no measurable difference, or inconclusive. Name unknown facts and failed checks. A comparative claim is inconclusive with an unexplained limiter, untuned side, unchecked errors, or unconfirmed work. Give evidence with each measured, inferred, or guessed claim. Include the machine, build, inputs, run count, spread, limiter, and threshold. Keep one primary number in a PR and link raw runs and profiling evidence in an existing authorized artifact location.

## Explicit ballpark exception

For an explicit user request for a quick ballpark, one run is enough. Still verify errors, output correctness, and that the intended work ran inside the timed region. Disclose the one-run limitation and label the result a ballpark with no variance estimate. If the run looks wrong, investigate before trusting it. A choice between options is never a ballpark. Do not use this exception for a comparative decision, adoption choice, or keep-or-revert verdict.

For an unmeasured claim, say it is unmeasured rather than inventing a number. This checklist grants no permission to spend on an evaluation, change a frozen runner, install tooling, or edit configuration.

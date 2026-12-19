# Performance issue

Native owner: [debug](../../debug/SKILL.md). This recipe selects measurement and repair instructions. It performs no measurement or execution by itself.

## Procedure

1. Capture a baseline on the interface that exhibits the complaint. Use [benchmark-checklist](../../benchmark-checklist/SKILL.md) before trusting the baseline or any later number. Record the workload, command, work completed, errors, sampling method, and artifact.
2. Trace the measured path and rank hypotheses in this order. Stop at the first change that meets the target.
   1. Remove work whose result is unused.
   2. Avoid repeating work.
   3. Do less work.
   4. Defer work.
   5. Move work off the visible critical path.
   6. Run independent work concurrently.
   7. Make the remaining work cheaper.
3. Do not infer a performance ceiling from reading source. Name the measured mechanism. If a fix crosses a function boundary, use [architect](../../architect/SKILL.md), then [plan](../../plan/SKILL.md) and an authorized [execute](../../execute/SKILL.md) pass. Give the executor specific files and the unchanged measurement procedure.
4. Review the diff separately with [review](../../review/SKILL.md). Capture the post-fix trace under the same conditions. Parse the actual JSON, profile, or queryable data and compare it with the baseline. Check each attempt before trying another.
5. Use [verify](../../verify/SKILL.md) for the regression gate and the real-interface measurement. A noisy, inconclusive, incomplete, or wrong-interface run is not a performance win. Remove unproven changes.
6. Cite baseline, post-fix result, delta, and artifacts in any separately authorized [PR](opening-a-pr.md). For sustained experiments rather than one repair, route to [hillclimb](hillclimb.md).

## Availability and boundaries

Use the profiler and control tools actually available on the host. A missing trace API, browser driver, or native profiler is an explicit verification gap. Do not install tools, call paid services, change permissions, or start a persistent mode or loop from recipe selection.

Return the baseline, post-fix number, delta, measurement command, workload, and artifact paths. Say what remains unproven.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/perf-issue.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).

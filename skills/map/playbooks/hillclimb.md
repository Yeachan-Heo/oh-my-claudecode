# Hillclimb

Native owner: [hillclimb](../../hillclimb/SKILL.md). Selection returns an experiment recipe. It does not launch a loop, spend an evaluation budget, or alter mode state.

## Procedure

1. Trace the target and list realistic workload dimensions such as data size, history, state, and concurrency. Reproduce the complaint before choosing the metric. If no case reproduces it, repair the reproduction first.
2. Fix one metric, its preferred direction, a target, and a checkable stopping predicate that requires both the target and a minimum number of attempts. Use the operator's supplied target and attempt floor. If either is absent, propose the missing value within the authorized time, cost, and attempt limits and agree it with the operator before running the experiment. Do not start with a target-only predicate or silently choose a floor that spends an unapproved budget. Record any maximum time, cost, or attempt limit. Never relax the target or attempt floor to claim success.
3. Build a repeatable measurement command and prove sensitivity with contrasting realistic workloads. It must print work completed and errors. Apply [benchmark-checklist](../../benchmark-checklist/SKILL.md), choose enough samples to distinguish noise, then freeze the procedure. Record the baseline and a passing regression gate before changing code. If the procedure must change, restart the baseline.
4. Use the existing [show-me-your-work](../../show-me-your-work/SKILL.md) decision trail. Record each attempt's ID, mechanism, change, before and after, delta, tests, kept-or-reverted decision, and note. Read prior attempts before the next. Keep operational evidence out of product source.
5. Rank hypotheses by the performance ordering in [performance issue](perf-issue.md) when measuring performance. Keep that ordering, not its first-win stopping rule. Each hypothesis names a source-level mechanism.
6. Route one bounded change at a time through [execute](../../execute/SKILL.md). For independent experiments, use an explicitly authorized [team](../../team/SKILL.md) with isolated writable locations. Never let experiments share a mutable branch or measurement output.
7. Measure before and after with the frozen procedure and rerun the regression gate. Keep a change only beyond the noise floor with correct behavior. Revert only that attempt's owned edits on a loss, wash, or regression. Never stack unmeasured changes. Keep simplicity that holds the number; reject speed that breaks behavior.
8. Use [review](../../review/SKILL.md) and [verify](../../verify/SKILL.md) as separate passes. If commits are authorized, make one per accepted change and stage only owned files. Log rejected attempts too.
9. On a plateau, change hypothesis category, inspect near-misses, or revisit the mechanism. Stop at the fixed predicate or a documented exhaustion of worthwhile ideas, never merely because the first plateau arrived. Budget and permission limits still stop the run. Publishing, if authorized, uses [opening a PR](opening-a-pr.md).

## Availability and boundaries

Do not start unattended wakes, watchers, paid model evaluations, or another persistent controller. A separately authorized native Ralph or Autopilot run owns continuation and cancellation. Missing measurement access is a disclosed gap, not an inferred win.

Return metric, target, baseline, final result and percent delta, attempts kept and reverted, one line per accepted change, trail path, and the best remaining hypothesis.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/hillclimb.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).

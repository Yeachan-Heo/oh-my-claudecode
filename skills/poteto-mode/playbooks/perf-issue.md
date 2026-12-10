### Perf issue

**You own the measurement story. Plan, review, verify the numbers.** Tie
every fix to a measurement; do not read source instead of measuring.

1. Capture a baseline trace on the matching surface (`/run`, the `qa-tester`
   agent, or the repo's own profiling command). Vet the baseline, and each
   later number, with the `benchmark-checklist` skill.
2. Trace the code to ground hypotheses. Do not claim a perf ceiling without
   running it first. Try the performance mantras in order, cheapest first:
   1. Don't do it. Stop work whose result nothing uses rather than
      cheapening it.
   2. Do it, but don't do it again.
   3. Do it less.
   4. Do it later.
   5. Do it when they're not looking.
   6. Do it concurrently.
   7. Do it cheaper.

   When an earlier mantra meets the target, stop.
3. Plan the fix from the trace. If it crosses a function boundary, `architect`
   first. Delegate implementation to an `executor` subagent using the
   `models` role's configured model (OMC's default is `sonnet`; raise to
   `opus` for complex work). Pick each subagent's model tier for the job, per
   the Subagents section. Review the diff. Capture a post-fix trace. Apply
   **Sequence Work into Verifiable Units** in `principles`, verifying each
   attempt before trying the next.
4. Parse and compare the artifacts (JSON to sqlite, diff). "Inconclusive" or
   wrong-surface is not a pass. Flag it.
5. Cite the measurement in the PR.
6. Run **Opening a PR**.

For sustained improvement against a metric rather than a one-off fix, use the
Hillclimb playbook (`hillclimb.md`).

**Reply:** baseline number, post-fix number, delta, artifact path.

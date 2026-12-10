### Hillclimb

**You own the metric and the experiment's integrity. Supervise and review.
Delegate the attempts.** For sustained, iterative improvement of one
measurable thing against a target. A one-off fix is Bug fix or Perf issue.
This is the loop.

Core discipline: one change, one measurement, keep or revert. Never stack
untested changes, and never claim a win from code inspection (**Prove It
Works** in `principles`).

1. Ground the workload and architecture before choosing the metric. Trace the
   target, name the realistic workload dimensions that can move the result
   (data size, history, state, concurrency), and select a case that
   reproduces the user's complaint. If no case reproduces it, fix the repro
   instead of hillclimbing. Then fix one metric, the direction that counts as
   better, and a checkable stop predicate that pairs a target with a floor on
   attempts so a lucky early win cannot end the run (the example "at least
   50% better than baseline and at least 10 iterations" is this shape). Use
   the user's numbers when given, otherwise agree them.
2. Build the measurement harness, prove its sensitivity, then freeze it
   (**Build the Lever**). Run contrasting realistic workloads and confirm
   the target case reproduces the symptom while easier cases separate as
   expected. If the harness cannot distinguish them, revise the workload or
   metric. Vet the harness with the `benchmark-checklist` skill before you
   freeze it, and make it print its error count and a count of the work done.
   Once frozen, one repeatable command emits the metric, sampled enough to
   clear the noise (median of N, not a single run). Record the baseline
   metric and a green run of the regression gate (the tests that must keep
   passing) before any change.
3. Open the decision log via the `show-me-your-work` skill. One row per
   attempt: id, hypothesis, change, before, after, delta, tests, verdict
   (kept or reverted), note. Read it before each attempt. Keep it out of the
   tree (gitignored).
4. Ground each hypothesis in the architecture model from step 1, so it names
   a specific mechanism ("defer X off the boot path because it blocks first
   paint"), not "try memoizing something". For a perf metric, order
   hypotheses by the performance mantras in step 2 of the Perf issue playbook
   (`perf-issue.md`). Borrow only their order, not that step's stop rule.
5. Loop, one hypothesis per iteration:
   - Hand the change to an `executor` subagent using the `models` role's
     configured model (OMC's default is `sonnet`; raise to `opus` for complex
     work) with a tight scope. Pick each subagent's model tier for the job,
     per the Subagents section. Supervise and review the diff rather than
     typing it (**Guard the Context Window** in `principles`). When several
     independent hypotheses are live, fan them to parallel subagents, each in
     its own worktree (the `team` skill owns worktree isolation, per
     **Separate Before Serializing Shared State**).
   - Measure before and after with the frozen harness, and run the
     regression gate.
   - Accept only when the metric moves past noise and the gate stays green.
     Otherwise revert the change in full. A tweak that "might help" is not
     kept.
   - One commit per accepted fix, staging only the files you changed
     (`git add <files>`, never `-A`). Log the row either way, kept or
     reverted.

   Each iteration ends in a check before the next begins (**Sequence Work
   into Verifiable Units**). If the run is unattended, borrow only the wake
   mechanism from the Autonomous run playbook (`autonomous-run.md`), not its
   stop rule.
6. Push past the first plateau. On a stall, several rejects in a row, pivot
   category, combine near-misses, re-read the source, or try something more
   radical before concluding the hill is climbed. Correctness and simplicity
   outrank the number. Revert a win that breaks behavior, and keep a
   simplification that holds the number (**Laziness Protocol**).
7. Stop when the predicate is met, or when the remaining ideas are marginal
   and not worth their cost. Do not relax the predicate to meet it, and do
   not quit while cheap untried hypotheses remain. If you are stuck, surface
   it instead of spinning.
8. Run **Opening a PR** with the accepted commits stacked in the order they
   landed.

**Reply:** the metric and target, baseline to final with the percent delta,
iterations run (kept vs reverted), each accepted fix on one line, the
decision log path, and the best idea you would try next if pushed further.

---
name: moonshot
description: Manual-only plan for one large, bounded change in four modes (speed, reduction, properties, invariants). Plans before cutting and reports each claim as Proved, Falsified, or Unverified.
metadata:
  credits:
    idea: gjc-superkit
    speed-lens: loopx
    license: Apache-2.0
disable-model-invocation: true
---

# Moonshot

Run this only when the user explicitly asks for a large jump in one of four modes. Do not start it for an ordinary fix, for a single metric climbed over many rounds (load `hillclimb` through `skill-router`), or for a known regression with a known cause (use `debug`).

## Rules

- Plan before the first cut: state the claim, the threshold that decides success, the files in scope, and the check for each claim.
- Name the physical limit as a number: bytes per second, cores, or the Amdahl bound from `benchmark-checklist` (load it through `skill-router`). Label every number as measured or estimated. Report only measured numbers as results.
- Cut in small steps. Run the check after each step and revert only the step that failed.
- A counterexample is evidence, not permission to fix. A fix needs its own plan.
- Give a narrow slice to `executor` or `architect`. Do not hand the whole goal to one agent.

## Modes

Pick one mode and read its file before you start.

1. Speed: [references/mode-1-speed.md](references/mode-1-speed.md). A 10x to 100x gain on one named operation.
2. Reduction: [references/mode-2-reduction.md](references/mode-2-reduction.md). Remove about half the code without changing behavior.
3. Properties: [references/mode-3-properties.md](references/mode-3-properties.md). Turn past bug classes into property tests.
4. Invariants: [references/mode-4-invariants.md](references/mode-4-invariants.md). Audit the implicit invariants the code relies on.

## Report

Write four sections:

1. Claim and threshold: the goal, the number that decides success, and the physical limit.
2. Plan: the options or cuts in order, with the expected effect of each.
3. Evidence: each measured or checked result, with the command or test that produced it. Timings follow `benchmark-checklist` loaded through `skill-router`; profiles follow `perf-diagnosis`.
4. Status: each claim labeled `Proved`, `Falsified`, or `Unverified`, with its proof. Keep failed and untested rows.

Do not report a speedup that came from an estimate.

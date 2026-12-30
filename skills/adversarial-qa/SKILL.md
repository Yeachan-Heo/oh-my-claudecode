---
name: adversarial-qa
description: Hostile end-to-end QA for runnable behavior - an eight-class scenario matrix, bounded repair cycles, and a report. Manual invocation only.
argument-hint: "[--tests|--build|--lint|--typecheck|--interactive|--custom <pattern>|--campaign]"
disable-model-invocation: true
metadata:
  credits:
    ultraqa: "oh-my-codex (MIT), plugins/oh-my-codex/skills/ultraqa/SKILL.md - cycle, status lines and report contract"
    auto-qa: "openclaw (MIT), .agents/skills/auto-qa/SKILL.md - repair campaign, ledger and clean-refactor rule (see references/campaign.md)"
---

# Adversarial QA

Run a hostile, dynamic end-to-end pass over runnable behavior. Generate scenarios that try to break the change, run them, diagnose every failure, repair the root cause, and clean up. Use it when a change must hold against misuse, interruption, stale state, a dirty tree, hanging commands, flaky tests, and misleading success, not only the happy path.

Choose the right lane:
- `/oh-my-claudecode:verify` - evidence that the requested behavior works.
- load `interrogate` through `skill-router` - read-only adversarial review of a design or diff, no fixes.
- `adversarial-qa` - scenarios that actively break runnable behavior, then repair.

## Inputs

- The goal and acceptance criteria. With no goal, derive one from the changed scope and state the derivation first.
- The runnable command or service and the existing tests.
- One goal flag selects the baseline. Without a flag the baseline is `--tests`.

Flags:
- `--tests` runs the project test command as the baseline.
- `--build` runs the build and probes the built artifacts.
- `--lint` runs the linter.
- `--typecheck` runs the type checker.
- `--interactive` drives an interactive CLI or service session. Delegate to the `qa-tester` agent, which manages the session itself: tmux in normal sessions, a background service with a log in provider sessions.
- `--custom <pattern>` runs the command that matches the pattern and verifies its exit status.
- `--campaign` runs a repair campaign across subsystems. Read `references/campaign.md` before starting.

## Cycle

Run at most 5 cycles. Each cycle has five steps:

1. Plan: write the goal, success criteria, stop condition, and safety bounds to `.omc/qa/<run-id>/matrix.md`. Create one row per scenario from `references/scenario-matrix.md`, with a Class from H1 to H8.
2. Baseline: run the selected goal flag. A failing baseline is a finding; record it as a row.
3. Scenarios: run each row's exact command under a timeout. Capture the exit code, the output, and an artifact path.
4. Diagnose and fix: for each failing row, name the root cause and the owner of the broken invariant. Fix the invariant in its owner, not only the reproducer, and add a regression check that replays the scenario.
5. Clean up: remove temporary harnesses, fixtures, logs, processes, and failed experiments. Then start the next cycle at step 1.

The run ends after a cycle in which the baseline and every row pass with artifacts and cleanup is complete.

## Rules

- A row without an artifact is INCONCLUSIVE, not PASS. A row whose exit code differs from Expected is never PASS, even when the output says success (H8). A check that ran zero items is INCONCLUSIVE, not PASS (H8).
- Rerun a flaky scenario a bounded number of times and report every result. Never accept one lucky green (H7).
- Never run destructive commands, print or store secrets, dump credentials, write to production, or start unbounded processes.
- Never wait without a timeout.
- Leave a dirty working tree untouched. Do not stash, reset, or check out files this run did not change. Record the tree state before and after the run.
- The same failure three times ends the run with a diagnosis. Do not try a fourth time.
- Fix only what the matrix proves broken. No unrelated refactors.
- Cycle 5 ends the run and lists the residual risks.
- The only state this skill writes is `.omc/qa/<run-id>/matrix.md` and its artifacts.

## Status line

End the run with exactly one status line:

- `ADVERSARIAL-QA COMPLETE: goal met after N cycles`
- `ADVERSARIAL-QA STOPPED: <max cycles or same failure three times>`
- `ADVERSARIAL-QA BLOCKED: <owner and next safe step>`
- `ADVERSARIAL-QA ERROR: <cause>`

## Report

Return `# Adversarial QA Report` with:
- **Goal and success criteria**, including the stop condition and safety bounds.
- **Scenario matrix**: the final table with every column.
- **Commands run**: exit code, purpose, timeout, key output.
- **Failures found**: root cause, user impact, safety impact.
- **Fixes applied**: files, rationale, scenarios, regression evidence.
- **Cleanup**: artifacts, processes, and worktree state before and after.
- **Residual risks**.

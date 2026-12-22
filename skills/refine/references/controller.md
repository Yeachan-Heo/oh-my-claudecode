# Controller: omc refine

SKILL.md says when to use the controller. This file lists its phases, commands and exit codes.

The controller is registered only with `OMC_REFINE=1`. Without it, `omc refine` fails with `unknown command 'refine'`: that means the switch is off, not a refusal. Then run the manual steps 0-4 in SKILL.md.

The controller keeps the call budget, the absolute deadline, the frozen rubric and the acceptance rule; you only write the copies and the guards.
It runs in phases. Read each reference on demand, when you reach its phase:

- `references/phase-2.md`: baseline judging of the original.
- `references/phase-3.md`: fixing the lowest criterion on a copy.
- `references/phase-4.md`: rescoring the copy and the acceptance and stop rules.
- `references/phase-5.md`: status, stop, report and the autoreason ranking.
- `references/autoreason.md`: roles and the choice tree for a ranking between candidates.

The commands:

- `omc refine init --target <file> [--profile <name>] [--goal 95] [--max-rounds 5] [--max-minutes 30] [--max-calls 14] [--judges claude,codex] [--review-only]`
  creates the run, copies the original and freezes the rubric. It calls no model. Its deadline is absolute.
- `omc refine judge <run-id> <pair-id> --candidate <file>` reserves two calls for the pair, then asks the two pinned
  judges through `omc ask --read-only`. The judges see the same blind prompt and no goal, earlier score or author.
  The reservation happens before the first call, so a reused pair id is refused.
- `omc refine record <run-id> <assessment.json> --round <n> --candidate <file> --guards <pass|fail> [--kind best]`
  scores the assessment and decides acceptance. `--round 0` scores the original; `--kind best` rescores the kept
  candidate after a rubric correction.
- `omc refine correct <run-id> <prev-sha256> <reason>` replaces the frozen rubric with its current profile version.
  The previous version is kept. Scores under the old version stop counting until the original and the kept best are
  scored again.
- `omc refine status <run-id> [--json]` and `omc refine stop <run-id>` read and end the run.
- `omc refine report <run-id>` writes `report.md` and `trajectory.json`.
- `omc refine borda-open <run-id> [--seed <n>]` draws and writes the presentation order of the next Borda round; `omc refine borda <run-id> <round> <ranks.json>` records the panel's rankings for that open round.

Exit codes: 0 when the command ran, 1 when the controller refused the step, 4 when the rubric changed after the
baseline.

# Phase 2: baseline judging

`OMC_REFINE=1` registers `omc refine`; without it the command is unknown and the controller is not available (run steps 0-4 of the skill instead).

Read this phase when a run has been created and no round-0 row exists yet. The controller is `omc refine`; every
number comes from its files, and the model never adds weights or decides acceptance.

## Preconditions

- `omc refine init --target <file> --profile <name>` has created `.omc/refine/<run-id>/`. Its output gives the run
  id, the deadline and the rubric sha256. Keep the run id for every later command.
- The guards in `guards.md` were run before this phase (see the skill's step 1). Record `pass` only when every
  guard you chose ran and passed. A guard that could not run is `unverified`, which is not `pass`.

## Judge the original

1. Score the original with a fresh judge pair. Pick a pair id that has not been used in this run, for example `p0`:

   ```
   omc refine judge <run-id> p0 --candidate <run-dir>/original.<ext>
   ```

   The command reserves two calls before the first model call. A pair id that was already reserved is refused,
   and so is a pair that would pass the call budget. The providers are the pair pinned at init (`judges` in
   `run.json`); do not change them between rounds.

2. Judges run read-only through `omc ask --read-only`. Each receives the same blind prompt: the candidate, the
   criterion names, the required reply shape and the rubric sha256. It holds no goal, no earlier score, and no
   author. Do not add anything to the prompt, and do not paste your own notes into the candidate.

3. The command writes `assessments/p0.json` and prints its path. Record it as round 0:

   ```
   omc refine record <run-id> <run-dir>/assessments/p0.json --round 0 --candidate <run-dir>/original.<ext> --guards pass
   ```

   The record recomputes the sha256 of the candidate file and refuses a mismatch. It scores the criteria with the
   frozen rubric and writes the baseline row. The row's `conservative` score is the lower of the two judge aggregates.

## When a judge does not answer

A timeout, a cut-off reply, or a reply that does not parse is recorded as `incomplete`. It is not a score, and the
controller does not retry it inside the same pair. To try again, start a new pair with a new id; that uses two more
calls from the budget. Do not treat an incomplete baseline as a baseline. Without a round-0 row, the controller
refuses every candidate with `no-baseline`.

## What to check in the output

- `unverifiedCriteria` of each judge, not only its `verdict` (a `fail` can hide a `null`): name every criterion that came back `null` in the report, and do not record
  the baseline as `pass`.
- `failing` and `blockers` on the row. These are the numbers later rounds must not exceed.
- `disagreement` above 10 points is not a baseline you can trust. Still record the row, because it is the
  controller's decision that counts, and say in the report that the judges disagreed.

## Stop here if

- `omc refine judge` refuses with `rubric-changed` (exit 4). `omc refine record` refuses with `rubric-changed` (exit 4) or `invalid-assessment`. Report the message and stop.
  Do not edit `rubrics.json` or the assessment to make the run pass.
- `omc refine status <run-id>` shows a stop reason. A stopped run is not resumed by this phase.

Go to phase 3 only after the round-0 row exists and has `"kept": true`.

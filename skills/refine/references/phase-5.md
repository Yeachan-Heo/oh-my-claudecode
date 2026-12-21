# Phase 5: status, stop, report and the autoreason strategy

`OMC_REFINE=1` registers `omc refine`; without it the command is unknown and the controller is not available (run steps 0-4 of the skill instead).

Read this phase when the run has stopped, when the user asks for its state, or when two or more candidates
compete and the rubric alone cannot separate them.

## Read the state (no model call)

```
omc refine status <run-id>
omc refine status <run-id> --json
```

`status` reads only files. It shows the calls used out of `--max-calls`, the rounds used out of `--max-rounds`,
the absolute deadline and the minutes left, the stop reason if there is one, and any rescore that a correction
still requires. Its numbers come from `run.json` and the call and round logs, so an interrupted session shows the
same limits and the same deadline when it resumes.

## Stop the run

```
omc refine stop <run-id>
```

A stop is final. It sets the stop reason to `stopped` and every later pair is refused. Use it when the user cancels,
or when a guard reveals that the artifact itself must change before more rounds are worth paying for.

## Report

```
omc refine report <run-id>
```

This writes two files in the run directory:

- `report.md`: the stop reason, the rubric version and hash, a row per round, the criterion scores of the original
  and of the best kept copy for each judge, and every criterion that came back unverified, by name.
- `trajectory.json`: the same rows as `iterations.jsonl`, for tools.

Report the original's conservative score, the best kept score, the round that produced it, and the path to that
round's copy. Applying the best copy over the original is the user's decision; this phase does not do it.

## Autoreason (when rubric scores are not enough)

When two candidates score the same, or when a rubric has no criterion that separates them, rank them instead. Read
`references/autoreason.md` for the roles and the choice tree. The controller records each ranking round:

```
omc refine borda <run-id> <ranks.json> --seed <n>
```

`ranks.json` is a JSON array of rankings, one per judge, each listing `A` (the incumbent), `AB` (the synthesis) and
`B` (the challenger) best first. The controller gives 3, 2 and 1 points, adds the sums, and names the winner.
A tie that includes A goes to A. The run converges when A wins two rounds in a row, and it stops at 25 rounds.
Use the seed the command prints to replay the presentation order the panel saw.

For code, the tests decide. A ranking never overrides a failing test.

## Stop here if

- `status` shows `rescore required`. The original and the kept best must be scored again under the new rubric
  version before any further round counts. Do that with `omc refine judge` and `omc refine record --kind best`.
- The report lists unverified criteria that matter for the goal. Say what would check each one; do not mark the
  run as passing.

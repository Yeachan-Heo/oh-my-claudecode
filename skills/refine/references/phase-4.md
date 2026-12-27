# Phase 4: rescore and accept

`OMC_REFINE=1` registers `omc refine`; without it the command is unknown and the controller is not available (run steps 0-4 of the skill instead).

Read this phase after phase 3 has written a copy under `round-N/`. The controller decides whether the copy is kept.
You only supply the judges' assessments and the guards result.

## Score the copy

Start a new judge pair with a new id, for example `p1`, and score the copy:

```
omc refine judge <run-id> p1 --candidate <run-dir>/round-N/candidate.<ext>
omc refine record <run-id> <run-dir>/assessments/p1.json --round N --candidate <run-dir>/round-N/candidate.<ext> --guards pass
```

`--guards` is `pass` only when every guard for this round passed (phase 3). The record prints the row. Read its
fields in this order:

1. `verdict`: `pass`, `fail`, `unverified` or `incomplete`.
2. `kept`: true when the controller accepted the copy. Its `reason` says why.
3. `conservative`: the lower judge aggregate. This is the only score the controller compares.
4. `failing`, `blockers`, `disagreement`: the numbers the acceptance rule read.

## How the controller decides

A copy is kept only when all of these hold:

- the conservative score is higher than the kept incumbent's;
- the guards passed;
- no criterion is below the minimum more than the incumbent has such criteria;
- no blocker was added;
- the two judges differ by 10 points or less;
- neither judge reported a `null` criterion (`unverified`).

A tie, a rejection, an incomplete pair and an unchanged copy are all no progress. The `reason` field names which rule
rejected the copy, so report it as written, not paraphrased.

## Stop rules

The controller stops the run itself when a rule fires. `omc refine status <run-id>` shows the stop reason and the rest of the limits:

- `target_met`: the copy was kept (its row has `kept: true`), its verdict is `pass` and the conservative score reaches
  the goal. The copy's bytes are the ones scored, because the sha256 was checked against the file. A rejected copy with
  a high score does not stop the run.
- `rounds`: the candidate count reached `--max-rounds`.
- `stall`: two candidate rounds in a row made no progress.
- `budget`: the next pair would exceed `--max-calls`.
- `time`: the absolute deadline has passed. A pair cannot be reserved after it.

Do not start another round by hand after a stop. A stopped run refuses every further pair.

## When the record refuses

- `sha256-mismatch`: the copy changed after the assessment was made. Judge the copy again with a new pair id.
- `judges`: the assessment has one judge only. A single answer never counts; judge the pair again.
- `rubric-changed`: exit 4. Stop and report it. A correction is a separate step, and the operator makes it.

Next: if the run is still open and the copy was kept, return to phase 3 with the new kept file. If the copy was
rejected, phase 3 may try one other criterion, but two rejected rounds in a row end the run with `stall`.

# Phase 3: fix the lowest criterion on a copy

Read this phase after the round-0 row is kept. A candidate is a copy of the artifact that changes only what the
lowest-scored criterion needs. The original is never written to.

## Choose the criterion

Take the per-criterion scores from `assessments/<pair-id>.json` of the last kept row. Use the lowest score from the
more cautious judge for each criterion (the judge whose aggregate is the row's `conservative` value). Work on the
lowest criterion; if several share the lowest score, take the one with the largest weight in the rubric. A
criterion scored `null` is `unverified`: say what would check it, but do not fix it by guessing.

Read the weight from `<run-dir>/rubric.json`, never from memory. The weights in `skills/refine/references/rubrics.json`
are the source, and the frozen copy in the run is the one the controller scores with.

## Make the copy

1. Create the round directory and copy the kept best file into it. The directory is `<run-dir>/round-N/`, where N is
   the next round number (round 1 for the first candidate):

   ```
   mkdir -p <run-dir>/round-N && cp <kept-file> <run-dir>/round-N/candidate.<ext>
   ```

2. Hand the executor (`oh-my-claudecode:executor`) the copy path, the criterion name, its evidence from the
   assessment, and the anchor it failed. Tell it to edit only that file, to change only what the criterion needs,
   and to leave every other part of the artifact as it is. Do not give it the goal, the other criteria's scores,
   or the judges' names: a fix chosen to please a score is the failure this loop guards against.

3. Read the copy after the executor returns. Check the diff against the kept file. A change outside the criterion is
   a reason to revert that part before scoring, not after.

## Guards

Run the guards from `guards.md` on the copy, not on the original. Write the result under the round in `guards.md`:
which guard ran, its command, and its result. A guard that could not run is recorded as `unverified`. The record
step turns a `fail` into a rejection with `guards`, and a rejected candidate counts as no progress.

## Stop here if

- The lowest criterion is `null` in every judge's assessment. Nothing reliable can be fixed; go to phase 5 and
  report the unverified criteria.
- The executor reports that the criterion cannot be fixed without a fact it does not have. Record that as the
  round's note, and score the unchanged copy in phase 4. An unchanged copy is no progress, which is the right
  outcome.

The copy is the only file this phase creates. Do not touch `original.<ext>`, `rubric.json`, `rubric.lock`, or any
earlier round.

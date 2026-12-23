---
name: refine
description: Point-and-fix loop for a draft plan, code change, prose, visual artifact, general artifact or PRD. Snapshots the shipped rubric profile at the first scoring call, has a fresh critic score each criterion, fixes the lowest criterion on a copy, and stops on pass, the round limit or two rounds without gain. Use when a verdict must rest on per-criterion evidence.
argument-hint: "<artifact-path> [--profile plan|code-change|prose-proposal|visual-artifact|general-artifact|prd] [--max-rounds N]"
disable-model-invocation: true
metadata:
  license: MIT
  credits:
    refine: claude-octopus
    author: nyldn
    url: "https://github.com/nyldn/claude-octopus"
---

# Refine

Score an artifact against a snapshotted rubric profile, fix the lowest criterion, and score again. The profiles, the 0-4 scale, the criterion minimum of 3 and the aggregate target of 95 come from `references/rubrics.json`, ported from the claude-octopus refinement rubrics (MIT). The script computes every number; the model never adds the weights.

## Arguments

- `<artifact-path>`: the artifact to refine. The original is never overwritten.
- `--profile`: `plan`, `code-change`, `prose-proposal`, `visual-artifact`, `general-artifact` or `prd`. When omitted, pick the profile that matches the artifact and say which one you picked. The `prd` profile scores the four PRD categories only; the sub-checks of `prd-score` are not used.
- `--max-rounds N`: fix rounds, 1 to 5. Default 5.

Run state lives in `.omc/artifacts/refine/<slug>-<timestamp>/`: `rubric.json`, `rubric.lock`, `anchors.md`, `guards.md`, one `round-N/` copy per round and `report.md`.

## Steps

**0. Profile.** Pick the profile. Its criteria and weights are fixed in `references/rubrics.json`, and the script scores exactly those criteria under their shipped names. The script cannot take a new, renamed, removed or reordered criterion. Create the run directory and write `anchors.md` there before any score: one artifact-specific anchor per criterion for each score level from 0 to 4. The critic uses the anchors; the script does not read them. Do not change `anchors.md` after seeing a score.

**1. Guards before the baseline.** Choose the checks that can really run (`references/guards.md`). For `code-change`, run them in a separate git worktree built from the state on disk, never in the user's checkout (`references/guards.md`). Record each check in `guards.md` with what was actually run and its result: `pass`, `fail` or `unverified`.

**2. Baseline score.** Spawn a fresh `oh-my-claudecode:critic` through Task. It gets no history from earlier rounds. Give it the artifact, the paths to `anchors.md` and `guards.md`, and the criterion names in order, read from `references/rubrics.json` for the chosen profile. It scores each criterion from 0 to 4 with evidence against the anchors, and writes `null` for a criterion it cannot check. Build `--scores` in that same order, then run the script. Its first call writes `rubric.json` and `rubric.lock`, a snapshot of the shipped profile; a later call with a different profile exits 4:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/rubric-score.mjs" --run-dir <run-dir> --profile <profile> --scores '<json array, one entry per criterion>'
```

Exit 0 means scored. Exit 1 is an unexpected failure. Exit 2 is invalid input: unknown profile, `--scores` is not a JSON array, a score is not null or a number from 0 to 4, or the array does not have exactly one entry per criterion. Exit 2 writes no baseline; fix `--scores` and rerun. Exit 4 (`rubric changed after baseline`) means the profile or its criteria differ from the frozen run. Stop and report it. Do not edit the rubric to make the run pass.

**3. Fix the lowest criterion.** `oh-my-claudecode:executor` works on a copy in `round-N/`. Round 1 copies the original; round N copies round-(N-1). For `code-change`, each copy is a separate git worktree. It fixes fixable `fail` guards first (`references/guards.md`), then changes only what the lowest-scored non-null criterion needs, starting with any criterion below 3. A null criterion is never edited: it is unverified, and no copy can fix it. The copy is the only thing it edits. The best copy is the highest aggregate without a `fail` guard.

**4. Re-score.** Run the step 1 guards on the copy and append the results to `guards.md` under `## round-N`. Spawn a fresh critic again with the same profile, the same `anchors.md` path, the updated `guards.md` path and the criterion names in order, score the copy, and run the script with the same `--run-dir`. A copy with a `fail` or `unverified` guard never gets `pass`; its verdict follows its guards. Then go back to step 3 unless a stop rule fires.

## Stop rules

The first rule that matches ends the loop:

1. verdict `pass` and every guard `pass`;
2. verdict `unverified`, a guard `unverified` or a baseline `fail`, no scored criterion is below 3 and every scored criterion is 4, so none can rise, and no fixable guard `fail`: the open items are null criteria, unverified checks and baseline failures, which no copy can fix; stop and report them;
3. `--max-rounds` reached (default 5);
4. the aggregate did not rise in two consecutive rounds.

The script's verdict: `unverified` when any criterion is `null`, even beside a scored criterion below 3 (that one is still listed in `failingCriteria`); otherwise `fail` when any scored criterion is below 3; otherwise `pass` only when the aggregate is at least 95. A `null` never gives `pass`.

## Report

Write `report.md` and summarise it in the reply:

- a table per round: each criterion's score, the aggregate, the failing criteria, and every guard with its result;
- the best copy (rule in step 3) with its round, aggregate, verdict and path; say so when no copy is free of a failed guard;
- every `unverified` criterion and every `unverified` or `fail` guard by name, with what would be needed to check it;
- the stop rule that ended the loop.

Steps 0-4 are the manual procedure, and they are the one to use unless the controller is on.

## Controller: omc refine

`omc refine` exists only with `OMC_REFINE=1`. When that is set and `omc refine --help` succeeds, use the controller for the whole run. Read `references/controller.md` before the first command: it lists the phases, the commands and the exit codes. A controller refusal prints its exit code, so report the code and stop; do not work around it. Without the switch, `omc refine` fails with `unknown command 'refine'`: the switch is off, so run steps 0-4.

Applying the best copy over the original is the user's decision. Do not apply it here.

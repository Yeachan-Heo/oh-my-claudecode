---
name: refine
description: Point-and-fix loop for a draft plan, code change, prose, visual artifact or PRD. Snapshots the shipped rubric profile at the first scoring call, has a fresh critic score each criterion, lets an executor fix the lowest criterion on a copy, and stops on pass, at the round limit, or after two rounds without aggregate gain. Use when a verdict must rest on per-criterion evidence rather than one opinion.
argument-hint: "<artifact-path> [--profile plan|code-change|prose-proposal|visual-artifact|general-artifact|prd] [--max-rounds N]"
disable-model-invocation: true
metadata:
  credits:
    refine: claude-octopus
    author: nyldn
    url: "https://github.com/nyldn/claude-octopus"
---

# Refine

Score an artifact against a rubric profile snapshotted at the first scoring call, fix the lowest criterion, and score again. The profiles, the 0-4 scale, the criterion minimum of 3 and the aggregate target of 95 come from `references/rubrics.json`, ported from the claude-octopus refinement rubrics (MIT). The script computes every number; the model never adds the weights.

## Arguments

- `<artifact-path>`: the artifact to refine. The original is never overwritten.
- `--profile`: `plan`, `code-change`, `prose-proposal`, `visual-artifact`, `general-artifact` or `prd`. When omitted, pick the profile that matches the artifact and say which one you picked. The `prd` profile scores the four PRD categories only; the sub-checks of `prd-score` are not used.
- `--max-rounds N`: fix rounds, 1 to 5. Default 5.

Run state lives in `<getOmcRoot()>/artifacts/refine/<slug>-<timestamp>/`: `rubric.json`, `rubric.lock`, `anchors.md`, `guards.md`, one `round-N/` copy per round and `report.md`. `<getOmcRoot()>` is the effective OMC state directory, normally `.omc` in the worktree; `OMC_STATE_DIR` or a `.omc-workspace` marker relocates it (see `docs/REFERENCE.md`).

## Steps

**0. Profile.** Pick the profile. Its criteria and weights are fixed in `references/rubrics.json`, and the script scores exactly those criteria under their shipped names. The script cannot take a new, renamed, removed or reordered criterion, and it refuses a score list that does not have one entry per criterion. Create the run directory and write `anchors.md` there before any score: one artifact-specific anchor per criterion for each score level from 0 to 4. The critic uses the anchors; the script does not read them. Do not change `anchors.md` after seeing a score.

**1. Guards before the baseline.** Choose the checks that can really run: the repository's tests, link checks, rendering at desktop and narrow width, or a user-supplied acceptance command. Run them on the original artifact and record in `guards.md`, under a heading for that round, what was actually run and its result. A missing tool or unavailable source is `unverified`, never `pass`. Label human or model judgments as such.

**2. Baseline score.** Spawn a fresh `oh-my-claudecode:critic` through Task. It gets no history from earlier rounds. Give it the artifact, the path to `anchors.md`, and the criterion names in order, read from `references/rubrics.json` for the chosen profile. It scores each criterion from 0 to 4 with evidence against the anchors, and writes `null` for a criterion it cannot check. Build `--scores` in that same order, then run the script. Its first call writes `rubric.json` and `rubric.lock`, a snapshot of the shipped profile; a later call whose profile differs exits 4. The lock covers only the profile; anchors and scores are not locked:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/rubric-score.mjs" --run-dir <run-dir> --profile <profile> --scores '<json array, one entry per criterion>'
```

Exit 0 means scored. Exit 1 is an unexpected failure, such as an unwritable run directory, or a `rubrics.json` that is unreadable or malformed. Exit 2 is invalid input: unknown profile, `--scores` is not a JSON array, a score is not null or a number from 0 to 4, or the array does not have exactly one entry per criterion. Exit 2 writes no baseline; fix the `--scores` array and run the command again. Exit 4 (`rubric changed after baseline`) means the profile or its criteria differ from the frozen run. Stop and report it. Do not edit the rubric to make the run pass.

**3. Fix the lowest criterion.** Create `round-N/` as a copy of `round-(N-1)/`, the latest round; `round-1/` is a copy of the original artifact. `oh-my-claudecode:executor` works on that copy. It changes only what the lowest-scored criterion needs, starting with any criterion below 3, and first restores any check that failed in `guards.md` for the previous round. The copy is the only thing it edits.

**4. Guards and re-score.** Run the guards from step 1 on the `round-N/` copy and record them in `guards.md` under round N. Spawn a fresh critic again with the same profile, the same `anchors.md` path, the criterion names in order and the guard results, score the copy, and run the script with the same `--run-dir`. Then go back to step 3 unless a stop rule fires.

## Stop rules

The first rule that matches ends the loop:

1. round verdict `pass`;
2. `--max-rounds` reached (default 5);
3. the aggregate did not rise in two consecutive rounds.

The script's verdict: `fail` when any scored criterion is below 3; `unverified` when any criterion is `null`; `pass` only when every criterion is at least 3 and the aggregate is at least 95. A `null` never gives `pass`.

The round verdict also reads that round's guards in `guards.md` and can only lower the script's verdict: `fail` when the script says `fail` or any guard failed; `unverified` when the script says `unverified` or any guard is `unverified`; `pass` otherwise. A failed or unverified guard never gives `pass`.

## Report

Write `report.md` and summarise it in the reply:

- a table per round: each criterion's score, the aggregate, the failing criteria, and each guard's command and result (`pass`, `fail` or `unverified`);
- the final verdict and the round that produced it, with the path to that round's copy;
- every `unverified` criterion by name, with what would be needed to check it;
- whether the loop ended on `pass`, the round limit or the no-gain rule.

Applying the best copy over the original is the user's decision. Do not apply it here.

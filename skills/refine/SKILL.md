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

Run state lives in `.omc/artifacts/refine/<slug>-<timestamp>/`: `rubric.json`, `rubric.lock`, `anchors.md`, `guards.md`, one `round-N/` copy per round and `report.md`.

## Steps

**0. Profile.** Pick the profile. Its criteria and weights are fixed in `references/rubrics.json`, and the script scores exactly those criteria under their shipped names. The script cannot take a new, renamed, removed or reordered criterion, and it refuses a score list that does not have one entry per criterion. Create the run directory and write `anchors.md` there before any score: one artifact-specific anchor per criterion for each score level from 0 to 4. The critic uses the anchors; the script does not read them. Do not change `anchors.md` after seeing a score.

**1. Guards before the baseline.** Choose the checks that can really run: the repository's tests, link checks, rendering at desktop and narrow width, or a user-supplied acceptance command. Record in `guards.md` what was actually run and its result. A missing tool or unavailable source is `unverified`, never `pass`. Label human or model judgments as such.

**2. Baseline score.** Spawn a fresh `oh-my-claudecode:critic` through Task. It gets no history from earlier rounds. Give it the artifact, the path to `anchors.md`, and the criterion names in order, read from `references/rubrics.json` for the chosen profile. It scores each criterion from 0 to 4 with evidence against the anchors, and writes `null` for a criterion it cannot check. Build `--scores` in that same order, then run the script. Its first call writes `rubric.json` and `rubric.lock`, a snapshot of the shipped profile; a later call whose profile differs exits 4. The lock covers only the profile; anchors and scores are not locked:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/rubric-score.mjs" --run-dir <run-dir> --profile <profile> --scores '<json array, one entry per criterion>'
```

Exit 0 means scored. Exit 1 is an unexpected failure, such as an unwritable run directory. Exit 2 is invalid input: unknown profile, `--scores` is not a JSON array, a score is not null or a number from 0 to 4, or the array does not have exactly one entry per criterion. Exit 2 writes no baseline; fix the `--scores` array and run the command again. Exit 4 (`rubric changed after baseline`) means the profile or its criteria differ from the frozen run. Stop and report it. Do not edit the rubric to make the run pass.

**3. Fix the lowest criterion.** `oh-my-claudecode:executor` works on a copy in `round-N/`. It changes only what the lowest-scored criterion needs, starting with any criterion below 3. The copy is the only thing it edits.

**4. Re-score.** Spawn a fresh critic again with the same profile, the same `anchors.md` path and the criterion names in order, score the copy, and run the script with the same `--run-dir`. Then go back to step 3 unless a stop rule fires.

## Stop rules

The first rule that matches ends the loop:

1. verdict `pass`;
2. `--max-rounds` reached (default 5);
3. the aggregate did not rise in two consecutive rounds.

The script's verdict: `unverified` when any criterion is `null`, even beside a scored criterion below 3 (that one is still listed in `failingCriteria`); otherwise `fail` when any scored criterion is below 3; otherwise `pass` only when the aggregate is at least 95. A `null` never gives `pass`.

## Report

Write `report.md` and summarise it in the reply:

- a table per round: each criterion's score, the aggregate, the failing criteria;
- the final verdict and the round that produced it, with the path to that round's copy;
- every `unverified` criterion by name, with what would be needed to check it;
- whether the loop ended on `pass`, the round limit or the no-gain rule.

Steps 0-4 are the manual procedure, and they are the one to use unless the controller is on.

## Controller: omc refine

`omc refine` exists only with `OMC_REFINE=1`. When that is set and `omc refine --help` succeeds, use the controller for the whole run. Read `references/controller.md` before the first command: it lists the phases, the commands and the exit codes. A controller refusal prints its exit code, so report the code and stop; do not work around it. Without the switch, `omc refine` fails with `unknown command 'refine'`: the switch is off, so run steps 0-4.

Applying the best copy over the original is the user's decision. Do not apply it here.

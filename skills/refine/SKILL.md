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

Score an artifact against a snapshotted rubric profile, fix the lowest criterion, and score again. Profiles, 0-4 scale, criterion minimum 3 and aggregate target 95 come from `references/rubrics.json` (claude-octopus rubrics, MIT). The script computes every number; the model never adds weights.

## Arguments

- `<artifact-path>`: the artifact to refine. The original is never overwritten.
- `--profile`: a profile of `references/rubrics.json`. When omitted, pick the matching one and say which. The `prd` profile scores the four PRD categories only; `prd-score` sub-checks are not used.
- `--max-rounds N`: fix rounds, 1 to 5. Default 5.

Run state lives in `<getOmcRoot()>/artifacts/refine/<slug>-<timestamp>/`: `rubric.json`, `rubric.lock`, `anchors.md`, `guards.md`, one `round-N/` copy per round and `report.md`. `<getOmcRoot()>` is the OMC state directory, normally `.omc`.

## Steps

**0. Profile.** Pick the profile; its criteria and weights are fixed. The script cannot take a new, renamed, removed or reordered criterion. Create the run directory and write `anchors.md` there before any score: one artifact-specific anchor per criterion for each level 0 to 4. The critic uses the anchors; the script does not read them. Do not change them after seeing a score.

**1. Guards before the baseline.** Choose the checks that can really run (`references/guards.md`). For `code-change`, run them in a separate git worktree built from the state on disk, never in the user's checkout. Record each check in `guards.md` with what actually ran and its result: `pass`, `fail` or `unverified`.

**2. Baseline score.** Spawn a fresh `oh-my-claudecode:critic` through Task, with no history from earlier rounds. Give it the artifact, the paths to `anchors.md` and `guards.md`, and the criterion names in order, read from `references/rubrics.json`. It scores each criterion 0 to 4 with evidence against the anchors, and writes `null` for one it cannot check. Build `--scores` in that order, then run the script. Its first call writes `rubric.json` and `rubric.lock`, a snapshot of the profile; a later call with another profile exits 4:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/rubric-score.mjs" --run-dir <run-dir> --profile <profile> --scores '<json array>'
```

Exit 0 means scored. Exit 1 is an unexpected failure: an unwritable run directory, or an unreadable or malformed `rubrics.json`. Exit 2 is invalid input (unknown profile, `--scores` not a JSON array, a score not null or 0 to 4, or not one entry per criterion) and writes no baseline; fix `--scores` and rerun. Exit 4 (`rubric changed after baseline`): the profile or its criteria differ from the frozen run. Stop and report it; do not edit the rubric.

**3. Fix the lowest criterion.** `oh-my-claudecode:executor` works on a copy in `round-N/`. Round 1 copies the original; round N copies round-(N-1). For `code-change`, each copy is a separate git worktree. It fixes fixable `fail` guards first, then changes only what the lowest-scored non-null criterion needs, starting with any criterion below 3. A null criterion is never edited: it is unverified, and no copy can fix it. The copy is the only thing it edits. The best copy is the highest aggregate without a `fail` guard.

**4. Re-score.** Run the step 1 guards on the copy and append the results to `guards.md` under `## round-N`. Spawn a fresh critic again as in step 2, with the same `anchors.md` and the updated `guards.md` path; score the copy and run the script with the same `--run-dir` and `--profile`. A copy with a `fail` or `unverified` guard never gets `pass`; its verdict follows its guards. Then go back to step 3 unless a stop rule fires.

## Stop rules

The first matching rule ends the loop:

1. verdict `pass` and every guard `pass`;
2. verdict `unverified`, a guard `unverified` or a baseline `fail`, no scored criterion is below 3 and every scored criterion is 4, so none can rise, and no fixable guard `fail`: no copy can fix the open items; stop and report them;
3. `--max-rounds` reached;
4. the aggregate did not rise in two consecutive rounds.

The script's verdict: `fail` when any scored criterion is below 3, even beside a `null`; otherwise `unverified` when any criterion is `null`; otherwise `pass` only when every criterion is at least 3 and the aggregate is at least 95. A `null` never gives `pass`.

## Report

Write `report.md` and summarise it in the reply:

- a table per round: criterion scores, aggregate, failing criteria, and every guard with its result;
- the best copy (rule in step 3) with its round, aggregate, verdict and path; say so when no copy is free of a failed guard;
- every `unverified` criterion and every `unverified` or `fail` guard by name, and what would check it;
- the stop rule that ended the loop.

Applying the best copy over the original is the user's decision. Do not apply it here.

## Controller: omc refine

With `OMC_REFINE=1` and `omc refine --help` working, run the loop with `omc refine init --target <file> --profile <name> [--max-rounds N]`. Details: `${CLAUDE_PLUGIN_ROOT}/docs/REFERENCE.md`, section `omc refine`; phases: `references/controller.md`. A refusal prints its exit code: report it and stop. Without the switch, `omc refine` fails with `unknown command 'refine'`: Steps 0-4 are the manual procedure.

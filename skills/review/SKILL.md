---
name: omc-review
description: Evaluate finished work for defects, risk, and simplification before it ships
---

# Review

Use this skill to evaluate work that already exists. Review never authors the
change it is judging.

This is the canonical review workflow. `ai-slop-cleaner` is an opt-in lane
within it.

## Iron Law

```text
NO FINDING REPORTED WITHOUT A VERIFIED FAILURE SCENARIO
```

The Iron Law covers correctness and risk findings. A reuse, simplification, coverage or standards finding quotes the rule it breaks or gives its code location instead.
## Goal
Find what is actually wrong, ranked by severity, with enough detail to act on.

## Workflow
1. Establish what changed and what it was meant to do.
2. Read the change against that intent.
3. Check correctness first, then risk, then simplification.
4. Verify each candidate finding before reporting it.
5. Report findings most-severe first.

## What to check
- **Correctness** — logic defects, edge cases, error paths, concurrency
- **Risk** — security boundaries, destructive operations, data integrity
- **Reuse** — existing utilities or patterns the change should have used
- **Simplification** — code that could be deleted or collapsed
- **Coverage** — behavior that ships untested

## Rounds
This section applies only when `omc review rounds status --pr <n>` prints a line starting with `PR <n>: round`. It prints `disabled` while `OMC_REVIEW_ROUNDS` is not 1, and a review without a pull request number cannot use it. When it does not apply, skip this section: the two-axis pass below stands as written.

1. Classify before choosing a pass. Save the diff from the repository root with `git diff <base>...HEAD > <file>`, then run `omc review rounds classify --diff <file>`. `docs-nav` means one reviewer and one independent verification instead of the two axes; `full` means the two axes below.
2. Call `report_findings` with `headSha` set to the pull request head SHA (required while the rounds are on: a call without it is an error) and `profile` set to the classify result. A profile saved for a head stays when a later call for that head omits it. Then run `omc review rounds record --pr <n> --artifact <review-id> --src-lines <n>` once for this review; `--src-lines` counts changed source lines, tests excluded. A review already recorded (same head, same findings) is refused and starts no round, unless it adds a profile to a round that has none, or sets docs-nav on a round recorded as full: then the recorded round takes the profile and its verdict. A round recorded as docs-nav keeps that profile. A review of a new head, or with different findings, is a new round.
3. Publish only `publish`. List `deferred` with its tags. Add `approachNote`, when present, as an advisory paragraph and name it in the verdict line. The round's `verdict` is counted from `publish`: a round that defers anything is COMMENT at best, never APPROVE, and a deferred blocking finding does not make the round REQUEST CHANGES.
4. For `omc review submit`, pass `--round` from `omc review rounds status --pr <n> --json`. Submit publishes the more cautious of the recorded round's verdict and the verdict of the findings the round publishes (REQUEST CHANGES, then COMMENT, then APPROVE), so a round never turns a non-APPROVE review into APPROVE. Once a round is recorded for the review, the saved review's own verdict is not used: it counts deferred findings, so a deferred blocking finding is never posted as REQUEST CHANGES. The status JSON lists each round with `publish`, `deferred`, `verdict` and `profile`. A clean `docs-nav` review is COMMENT, never APPROVE.
5. After fixes, push the new head and review it again: that review is a new round with its own verdict. Outcomes reported on the same head do not change the recorded verdict.

Axes, set only on critical and high findings and only when the evidence settles them:
- `direction`: `certifies-falsely` means the code reports a success that is not true; `fails-closed` means the code refuses or stops where it should go on.
- `baseline`: `regression` means behavior that worked before now breaks; `new-surface` means behavior that had no prior version is added.

At the critical floor, a blocking finding (HIGH confidence, not fixed) marked `fails-closed` and `new-surface` is deferred, not published.

## Two axes, run apart

A substantial diff is reviewed as two parallel sub-agent passes, reported separately — never merged or cross-ranked, because a change can pass one axis and fail the other (standards-conforming but wrong behavior; faithful but convention-breaking):

- **Standards axis** — the diff against the repo's documented standards plus a judgement-call-only smell baseline; anything tooling already enforces is skipped. The standards set is discovered, not assumed: search the repo for standards documents (CLAUDE.md/AGENTS.md, `docs/standards/` volumes, `CONTRIBUTING.md`, `CODING_STANDARDS.md` or equivalents) and review against whatever exists — a standards file you didn't look for is a standard you didn't apply.
- **Intent axis** — the diff against what the work was meant to do — the task, spec, or ticket acceptance criteria: requirements missing or partial, behavior nobody asked for, each finding quoting its source line.

Keep each sub-agent brief under ~400 words and pointed at one axis. Aggregate without picking a single winner across axes — that reranking is what the separation exists to prevent; state each axis's verdict on its own. A small diff stays one pass.

## Review units (opt-in with `--units`)

Only when the invocation includes `--units`, or the user agrees to the suggestion below, and only for a change too large for one reader, run `omc review plan --base <ref> --json` (read-only). It lists at most six units with their files, the excluded files with their reason, and `wrapperSignal`. Give each unit its own error pass and design pass, using [units](references/units.md); report them apart from the two axes above. Angle 1d (language pitfalls) and angle 1e (wrapper routing) run in this mode only; angle 1e runs when `wrapperSignal` is not explicitly `false`; see [angles](references/angles.md). Without `--units` the review is the two-axis pass above, with no unit passes and no angles 1d or 1e.

Suggestion (only when the environment sets `OMC_REVIEW_SUGGEST_UNITS=1`; otherwise skip this paragraph): run the same plan command without `--units` and read its `suggestUnits` key. When it is `true`, tell the user the change is too large for one reader and that unit mode adds `extraPasses` passes, then ask whether to run them. Without a yes, do the two-axis review above as written. When the key is `false` or absent, do the two-axis review and do not ask.

In unit mode, save the diff the plan read once, before any reviewer starts: `git diff "$(git merge-base <base> HEAD)" > <file>` from the repository root, and note `git rev-parse HEAD` as the head. Every unit reviewer reads that saved diff, and it wins over a later version of a file. Untracked files are not in the diff: have the reviewer read each one named in the plan directly. The report follows the reporting rule in [units](references/units.md).

## Rules
- Separate lanes: the reviewer must not be the author's same active context.
- Verify before reporting. A plausible-sounding finding that does not reproduce is noise.
- State severity honestly; do not pad the list to look thorough.
- "No findings" is a valid result when the work is sound.
- Advisory by default — review informs, it does not gate. Hard gates (release,
  security, destructive operations) stay separate and fail closed.

## Rationalization table

| Excuse | Reality |
|--------|---------|
| "This is only style, it does not matter" | Correctness and risk findings need a verified failure scenario; style and convention findings quote their rule or give the code location. |
| "It looks wrong, I will flag it without checking" | Verify before reporting. A plausible finding that does not reproduce is noise. |
| "The author obviously meant this" | Check intent against the task, spec, or ticket, and quote its source line. |
| "I will fix it myself to save time" | Review never authors the change it judges. Hand the fix back to the author. |
| "Everything is severe, so rank it high" | State severity honestly; do not pad the list to look thorough. |

## Output
- Findings, most-severe first, each with file, line, and either a concrete failure scenario (correctness, risk) or the quoted rule or code location (other lenses)
- What was checked and found clean
- Anything that could not be assessed

If the `report_findings` tool is available, call it with the final findings (and again with outcomes after fixes; that call repeats the same `headSha` and `profile`); a failed call is reported and never changes the review. Pass `headSha` with the full SHA (40 or 64 hexadecimal characters) of the commit reviewed (for a pull request, its head, as `git rev-parse HEAD` of that checkout gives it): `omc review submit` refuses a review that names another head, so after a new push repeat the review. While OMC_REVIEW_ROUNDS=1, `headSha` is required, also for a review without a pull request. After a /clear, pass the `session` argument when the current session id is known: without it the call saves under the id the server started in, and the reply names that id.

## Quality Gates

Before finalizing the review, check the existing merged OMC `qualityGates["omc-review"]` entries (project stage entries replace the user list; see `docs/quality-gates-configuration.md`). If there are no entries, do not call `omc quality-gates list`, spawn gate tasks, or add a Quality Gates section or gate records to the review output. If there is at least one entry, call `omc quality-gates list --stage omc-review --json` and show every validation error. For each available gate, spawn one independent Claude Code `Task` that loads the named skill from `resolvedPath`, reviews the same changes, and returns `VERDICT: PASS` or `VERDICT: BLOCK` plus findings. Use the configured model override when present; do not pass another reviewer's output to the gate. Reuse the same gate lane if the change is revised and reviewed again.

When gates are configured, record `{ gate, mode, verdict }` for each gate in a Quality Gates section of the review output. Unresolved skills are `gate_unavailable` with a visible warning, never PASS; they do not fail the review stage. A blocking `BLOCK` makes the overall result `REQUEST CHANGES`; advisory results are informational and never block.

## Terminal State

```text
This phase is complete ONLY when every finding has file, line, severity and either a failure scenario (correctness, risk) or the quoted rule or code location (other lenses), or the result states no findings, and every configured gate has a verdict.
In a launch or team run, return to the caller. Otherwise, with findings, hand them to the author; once the author has applied the fix, invoke `verify` to prove it against the same scenario. With no findings, report and stop. Do not author the fix from here.
```

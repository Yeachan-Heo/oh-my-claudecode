<!-- Adapted from zeroshot's code review templates (MIT): native_v2_templates/code_review/triage.md, unit_review.md, unit_design.md. -->

# Review units

Use these briefs with the output of `omc review plan --base <ref> --json`. The plan gives the units (`name`, `files`, `changedLines`), the excluded files with their reason, and `wrapperSignal`.

## Triage

Read the change before any reviewer starts.

1. Write a summary: what the change is meant to do, how it does it, the components it touches, and its riskiest areas (persistence, concurrency, security boundaries, public interfaces, migrations, error paths). Five to twelve sentences.
2. Check the units from the plan. Each unit holds files that must be read together: an implementation with its test, and its callers or configuration. Every changed file is in exactly one unit, unless the plan excluded it with a reason.
3. For each unit, name its `focus`: what its reviewer must check, and which files outside the unit are worth reading for context.

Do not report problems yet and do not modify files.

## Unit review

Your scope is one unit: its `name`, its `files`, and its `focus`. Other reviewers cover the rest of the change. Read the hunks for your files in the saved diff. The saved diff wins over the current file: where they differ, review the diff and note the difference. Read each untracked file in your unit directly, then the code those files call.

Examine every changed hunk in your scope and report every real problem. On a large unit, review the riskiest code first. Return an empty list when there is nothing to report.

You may report a problem in another file when a change in your unit causes it, for example a caller that the change did not update.

## Unit design

Your scope is the same unit. Other reviewers look for bugs there. Your job is the quality of the code: what makes this change harder to understand, change, test or use correctly than it needs to be.

Check design (logic in the wrong module, mixed responsibilities, interfaces that are hard to use correctly), duplication (copies that must be kept in step, with both places named), readability (misleading names, unexplained magic values, deep nesting), leftovers (dead code, unused parameters or imports, debugging output), conventions (a departure from a pattern this codebase follows elsewhere, with a place where it is followed), and tests (new behaviour without a test, or a test that cannot fail).

Report each problem with its evidence. Do not report formatting or preferences that no convention here supports.

## Reporting

A unit's error review and its design review are reported separately, and both are kept apart from the standards and intent axes. Do not rank them against each other.

The report lists every changed file in one of three groups: reviewed (it is in a unit), excluded (with the reason from the plan), or uncovered (no unit review reached it; name it, so the gap is visible).

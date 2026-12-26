---
name: maintain-verification-skill
description: "Keep a project's verification skill and feature map current. Run old instructions first, compare changed source, drive every feature live, and separate doc drift, driver gaps, product regressions, and blocked prerequisites."
aliases: []
metadata:
  credits:
    verification-skill-maintenance: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Maintain a verification skill

Keep the project's runnable verification instructions and feature map true to its current behavior. Source reading alone cannot establish that a user journey works.

## Outcomes and edit scope

Report `clean` when every feature has source and live coverage with no corrections needed. Report `changed` for corrections that were rerun successfully. Report `blocked` when coverage could not finish. List product regressions separately, even when documentation was corrected during the same run. A blocked or broken entry point cannot be called clean through another path.

Edit only the selected verification directory, including its `SKILL.md`, `features/`, and owned driver scripts. Do not edit product code. Route product fixes to `execute`. Keep retained evidence outside disposable app data. Never weaken coverage or assertions to hide a bug.

## 1. Locate the existing contract

Use native project discovery. Respect `.claude/skills/verify/SKILL.md` before the OMC skill at `<getOmcRoot()>/skills/verify/SKILL.md`, normally `.omc/skills/verify/SKILL.md`. Follow the effective OMC state root and any per-app skills linked by the canonical entry. Keep the resolved canonical home. If the user named a verification skill, use it. If several unlinked targets remain, report the ambiguity rather than editing all of them. If none exists, point to `create-verification-skill`.

Read the skill, feature index, feature files, and helper invocations. Collect every recorded command, manual check, user entry point, prerequisite, expected outcome, and evidence path. Note the last recorded revision for comparison with changed sources.

## 2. Run the old verification first

Before editing the verification, execute its existing instructions and record the results. Use the recorded disposable launch, doctor, live drives, command checks, evidence capture, and cleanup. If a prerequisite prevents execution, retain the attempted command and failure. Do not manufacture a passing baseline by updating expectations first.

Doctor must establish the owned instance's identity, expected build, endpoint or session, data directory, readiness, and test authentication. Run it before driving and on each fresh short-lived CLI session. After any failed drive, run doctor again. If doctor cannot detect a wedged UI state, reset or relaunch before continuing.

Keep evidence from failed attempts. Clean only owned processes, sessions, fixtures, and disposable data after failures as well as after successful runs. Verify that cleanup retained the named evidence. Do not kill by process name or touch a user's profile or history.

## 3. Check the map against source changes

Compare the README index with its sibling feature files. Correct missing, duplicate, or dead links inside the verification directory. Cover every feature file from current source, not only files whose prose looks stale.

Inspect all relevant source changes since the recorded revision, including current worktree changes, renamed commands, moved routes, new user entry points, and new prerequisites. With no recorded revision, state that limitation and inspect the available history plus current entry points. Require a concrete source path before declaring a missing feature.

For each feature, record its source entry points, whether the description and assertions still match, and a live recipe that exercises its sub-features and user paths. Source readers can work independently. One driver owns each live instance, so concurrent readers never double-drive it. Merge overlapping recipes where that preserves coverage, not by dropping entry points.

## 4. Drive every feature live

Run a live pass even when source appears unchanged. Use the skill's own launch model. Drive one owned long-lived server or UI serially, or use fresh isolated sessions for short-lived CLI commands. Exercise every mapped feature at least once and account for each mapped entry point as exercised, failed, or blocked. Rerun every applicable recorded command and manual check.

Capture the action, resulting observable state, side effects, exact command, exit status, and feature ID. Preserve prior evidence through every reset and cleanup. A feature is `verified-unreachable` only as a reachability finding with the route attempted and concrete unmet prerequisite, such as authentication, entitlement, OS support, or external state. It is not a behavior pass. Add missing prerequisites to the map.

If a doctor failure comes from skill drift, correct it within edit scope and retry once. Restart only what the correction invalidates. Re-drive every corrected helper or recipe live before calling it proven. Helpers must be executable and their invocations documented. Final teardown follows the last drive, including re-proofs, and confirms that owned resources are gone while proof artifacts remain.

## 5. Classify before correcting

- **Doc drift.** The app still works as intended, but the skill names the wrong command, entry point, prerequisite, or expectation. Correct it and rerun the journey.
- **Harness gap.** The behavior works, but the verification driver cannot reach or assert it. Fix only owned verification scripts and instructions, then prove the correction live.
- **Product regression.** The real app violates the intended behavior. Retain the failed assertion and reproduction, report the bug, and leave the coverage requirement intact. Do not rewrite the map to bless the regression.
- **Blocked prerequisite.** Missing tools, test credentials, data, platform support, or external state prevent the check. Name the attempted path and prerequisite. Do not auto-install tools or call an unrun check verified.

Update the skill and feature map in place with the date, revision, executed commands, evidence locations, and explicit coverage gaps. Report any coverage reduction and its cause. If independent apps need separate verification directories, retain a canonical `verify` entry that routes to them rather than silently replacing it.

## 6. Record and hand off

Use `appendLedgerEntry` and `defaultLedgerPath` from the installed package's `dist/features/verification-ledger/index.js`. `kind` names the workflow that ran the check, for example `fix-ci`. Write through `appendLedgerEntry(defaultLedgerPath(), entry)`, never raw TSV rows or a hard-coded state directory. The writer owns locking, header creation, and cell sanitization.

Record the verdict actually earned with the commands and retained evidence. `live-ui-verified` requires a real UI flow, `unit-test-verified` requires an executed suite, and `type-check-only` covers build, lint, or typecheck alone. Describe CLI and API live evidence without mislabeling it a UI run. Use `verifier-failed` for a failed check and `verifier-blocked` for a missing prerequisite. No unrun journey earns a positive row.

Report the outcome, covered features and paths, corrections, product bugs, blocked prerequisites, and retained evidence. Keep source coverage, loaded-contract checks, and actual live acceptance distinct. Loading the skill or matching its text is not execution of the generated verification.

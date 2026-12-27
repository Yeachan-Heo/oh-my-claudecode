<!-- Ported from openclaw .agents/skills/test-audit/CAMPAIGN.md (MIT). -->

# Test-pruning campaign

Prune one subsystem in one PR. Apply [SKILL.md](../SKILL.md) to each lane. Finish each numbered step before starting the next.

## 1. Baseline

Pin the base branch. Record test and support line counts and a result for every in-scope test file. List baseline failures separately as possible product bugs.

## 2. Lanes and inventory

Assign every test file and QA scenario to exactly one production owner lane, not a filename prefix. Include shared core boundaries and QA or live harnesses.

## 3. Read-only ledger per lane

Give each lane to its own read-only agent. The agent reads every assigned test in full, including parameter tables. It also reads the production owners and their entry points, callers, history, and CI routing. Each test declaration goes into a written **ledger** with one rating: R, F, C, or D, as defined in SKILL.md. An `it.each` is one declaration unless its rows need different ratings; then rate each row.

Check assertions, not titles. Finish only when every declaration has a rating and evidence.

## 4. Layer plan per lane

In a second read-only pass, correct the ledger and find redundant layers. Prefer real transport with fake networking over mocked collaborators. For each lane list retired files, the keeper for each contract, assertions to transfer, and removable production seams.

## 5. Cutover

Edit lane by lane. Serialize changes to shared harnesses and support files through one owner. With each lane, remove the test-only production seams it unlocks: injection parameters, getters, reset exports, and indirection layers. Register moved suites in CI routing and test inventories. Put durable test-ownership rules in the subsystem's `AGENTS.md`, drawn from mistakes this campaign actually found.

Done when every lane plan is applied and each lane's keepers pass.

## 6. Preservation review

Assign one independent reviewer per boundary group. Compare deletions with keepers for lost contracts, unreachable paths, and assertions that cannot fail.

For each restored contract that SKILL.md's mutation rule covers, make one deliberate **mutation** of the production owner and confirm the keeper goes red, using the backup, restore and digest steps in [the mutation procedure](mutation.md). Reviewers share one working tree, so each takes the `.omc/test-audit/mutation.lock` in [the mutation procedure](mutation.md) before its backup and holds it until its restore digest passes; no two mutations overlap. Then restore the source byte for byte and check its sha256 digest against the digest recorded before the mutation.

Done when every reported gap is restored or rejected with source evidence, and every restored contract has a caught mutation.

## 7. Product defects

A baseline failure that survives into a keeper is a bug report. Fix it at its owner as a separate commit, and prove it through the real user flow, with a **control** run that reverts the fix and shows the old behavior. Record unrelated product discrepancies as follow-ups instead of fixing them in the campaign.

Done when each repaired defect has a failing control and a passing candidate on the same harness.

## 8. Reconcile and hand off

Campaigns outlive many base-branch commits. Merge the base branch rather than rebasing a long, many-commit campaign. When the base branch modified a file the campaign deleted, keep the deletion. Port the new contract into the keeper instead, and confirm every new regression the base branch added still has a home. Rerun the broad subsystem suite on the merged head. Locally rerun only the tests touched by the merge or failed in CI.

Record maintainer decisions for generic compatibility flags in the PR evidence rather than editing gates.

Hand off with the SKILL.md report, plus baseline and final test and support line counts (production counted separately), lanes, retired layers, keepers, preservation gaps with their mutations, and product defects with control and candidate proof.

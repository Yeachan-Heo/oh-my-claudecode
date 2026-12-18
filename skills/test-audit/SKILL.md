---
name: test-audit
description: Prune one test lane with a written ledger. Rate each test R (keep), F (repair assertion), C (consolidate into a named owner), or D (delete with proof); confirm kept contracts with a sha256-checked mutation.
argument-hint: "<lane>"
disable-model-invocation: true
metadata:
  credits:
    test-audit: openclaw
    license: MIT
    url: "https://github.com/openclaw/openclaw/tree/main/.agents/skills/test-audit"
---

# Test Audit

Prune one lane at a time. A lane is the set of tests whose production owner is the same module or subsystem. Assign each test to exactly one lane by what it exercises, not by filename prefix.

Follow [the campaign procedure](references/campaign.md) in order. Record every declaration in the lane ledger at `.omc/test-audit/<lane>.md`, using [the ledger template](references/ledger.md).

## Ratings

Every test declaration gets one rating. An `it.each` is one declaration unless its rows need different ratings.

- **R (keep)**: guards a contract. Name the contract and the bug it catches. A test that only moves to a better-named file stays R; note the move.
- **F (repair)**: the contract is right but the assertion is vacuous, for example a negative check that passes when only one of several items is missing. Repair the assertion; keep the test.
- **C (consolidate)**: the contract is covered elsewhere. Name the owner that absorbs the assertion first: a sibling table case, a stronger boundary suite, or the shared owner in another package. Transfer the assertion before removing the test.
- **D (delete)**: no contract remains. Name the proof that remains, or state why no contract exists.

Check assertions, not titles. A lane is finished only when every declaration has a rating and evidence.

## Limits

- API, configuration, migration, and security contracts are never deleted for being hard to test. Rate them R, or consolidate them into a named owner.
- Never delete a test from a failing baseline. A baseline failure is a bug report: record it, fix it at its owner in a separate change, and prove the fix with a control run.
- Remove a test-only production seam only when the lane no longer needs it: injection parameters, getters, reset exports, indirection layers.

## Mutation check

A kept contract is accepted only after a mutation turns its keeper red:

1. Run `sha256sum` on the production file and copy it to `.omc/test-audit/mutation/`.
2. Make one change to the production file.
3. Run the keeper. It must fail; record the failing test name.
4. Restore the file by copying the backup back. Do not use `git checkout`: it also discards uncommitted work in that file.
5. Run `sha256sum` again. The digest must equal the one from step 1.

One change per mutation, so a red keeper points at one contract.

## Report

Hand off the ledger, rating counts per lane, test and support line counts before and after, retired files, keepers, preservation gaps with their mutations, and product defects with control and candidate runs.

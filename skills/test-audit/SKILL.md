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

Rule: one mutation is required for each R test that is the single keeper of a contract that a lane moved, consolidated, or restored. Every other R test needs only its named contract and bug. The same rule applies in [the campaign procedure](references/campaign.md), step 6.

The mutation edits a production file in the user's working tree, which may hold uncommitted work. Mutations run one at a time across all lanes and reviewers. Before step 1, take the lock with `mkdir .omc/test-audit/mutation.lock`; if `mkdir` fails, another mutation holds it, so wait and retry. Write the holder's lane and file into `.omc/test-audit/mutation.lock/owner`. Remove the lock with `rmdir` after step 7. No agent computes a digest, backs up, or edits a production file while another agent holds the lock. Run it this way:

1. Compute the sha256 digest of the production file with `sha256sum`.
2. Back up the file to `.omc/test-audit/mutation/<repo-relative path with / replaced by __>.<sha256>`, where `<sha256>` is the digest from step 1, and run `sha256sum` on the copy: it must equal that digest before the first edit. The path makes each backup name unique, so two files with one basename cannot overwrite each other.
3. Write `mutation in progress: <file> <backup>` to the lane ledger, with the backup path from step 2.
4. Make one change to the production file.
5. Run the keeper. It must fail; record the failing test name. Restore the file from the backup in this same step, even if the keeper run fails, hangs, or is interrupted. Do not use `git checkout`: it also discards uncommitted work in that file.
6. Run `sha256sum` on the restored file. The digest must equal the backup's digest.
7. Remove the `mutation in progress` line from the ledger only after step 6 passes.

On resume, read the ledger before anything else. If a `mutation in progress` line exists, restore the named file from its backup, check the digest, and remove the lock with `rmdir` before any other work.

One change per mutation, so a red keeper points at one contract.

## Report

Hand off the ledger, rating counts per lane, test and support line counts before and after, retired files, keepers, preservation gaps with their mutations, and product defects with control and candidate runs.
